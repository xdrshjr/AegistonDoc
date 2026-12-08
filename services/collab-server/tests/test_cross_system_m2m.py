"""Exercise the Collab-to-KB boundary with and without PostgreSQL and Redis."""

import asyncio
import json
import os
import socket
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncpg
import httpx
import pytest
from alembic import command
from alembic.config import Config
from collab_server.agents import modes
from collab_server.agents.tools import ToolContext, ToolServices
from collab_server.kb_client import ClaimInput, KBClient
from collab_server.kb_connection import KBConnectionStore
from collab_server.main import create_app as create_collab
from collab_server.models import KBConnection
from collab_server.sidecar_client import SidecarClient
from fastapi import HTTPException
from kb_server import retrieval_routes
from kb_server.main import create_app as create_kb
from kb_server.models import (
    KB_EMBEDDING_DIM,
    KbDocument,
    KbDocumentChunk,
    ServiceApiKey,
)
from kb_server.retrieval_schemas import (
    ChannelScores,
    CitationItem,
    QaResponse,
    RetrievedChunk,
    RetrieveResponse,
    VerifyClaimsResponse,
)
from kb_server.service_keys import generate_service_key
from shared_py.ai_hub import ModelHub
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import access_token
from shared_py.config import (
    CollabSettings,
    KbSettings,
    get_collab_settings,
    get_kb_settings,
)
from shared_py.db.models import AuditLog, User
from shared_py.schemas.stream import CollabAgentState, StreamMessage
from sqlalchemy import select
from sqlalchemy.engine import URL, make_url
from test_agents import PARA, DeterministicModel
from test_runs_stream import RunAPI, decode, final_value


async def execute_ddl(url: URL, *statements: str) -> None:
    try:
        connection = await asyncpg.connect(
            url.set(drivername="postgresql").render_as_string(hide_password=False),
            timeout=3,
        )
    except (OSError, TimeoutError):
        if os.getenv("CI") == "true":
            pytest.skip("PostgreSQL is unavailable")
        raise
    try:
        for statement in statements:
            await connection.execute(statement)
    finally:
        await connection.close()


ADMIN_PATH = "/api/v1/admin/kb-connection"
SCOPES = ["kb:retrieve", "kb:qa", "kb:verify"]
CLAIM_TEXT = "The threshold is 45 dB"
METRIC_TEXT = f"信号处理测量结果。{CLAIM_TEXT}。"
KB_URL = "http://kb"
VECTOR = [1.0] + [0.0] * (KB_EMBEDDING_DIM - 1)


def user(role: str) -> User:
    return User(
        id=uuid4(),
        username=uuid4().hex,
        display_name=role,
        sys_role=role,
        status="active",
        password_hash="unused",
        token_version=0,
        must_change_password=False,
    )


def headers(settings, actor, caller_trace, trace_id):
    return {
        "Authorization": f"Bearer {access_token(settings, actor)}",
        "X-Request-ID": caller_trace,
        "traceparent": f"00-{trace_id}-0123456789abcdef-01",
    }


class TracedTransport(httpx.ASGITransport):
    def __init__(self, app):
        super().__init__(app=app)
        self.requests: list[httpx.Request] = []

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        assert request.url.host == "kb"
        self.requests.append(request)
        response = await super().handle_async_request(request)
        trace_id = request.headers["traceparent"].split("-")[1]
        assert response.headers["traceparent"].split("-")[1] == trace_id
        assert response.headers["X-Trace-Id"] == trace_id
        return response


class MemoryRedis:
    def __init__(self):
        self.data: dict[str, bytes] = {}

    async def exists(self, key):
        return key in self.data

    async def get(self, key):
        return self.data.get(key)

    async def set(self, key, value, *, ex):
        assert ex > 0
        self.data[key] = value.encode()

    async def eval(self, _script, keys, key, rpm):
        assert keys == 1 and key.startswith("kb:ratelimit:service_key:")
        assert rpm == 120
        return [1, 0]


class MemorySession:
    def __init__(self, *, actor=None, key=None):
        self.actor = actor
        self.key = key
        self.audits: list[AuditLog] = []

    def add(self, row):
        assert isinstance(row, AuditLog)
        self.audits.append(row)

    async def get(self, model, identifier):
        if model is KBConnection:
            assert identifier == "default"
            return None
        assert self.actor is not None and model is User and identifier == self.actor.id
        return self.actor

    async def scalar(self, stmt):
        assert self.key is not None
        assert list(stmt.compile().params.values()) == [self.key.key_hash]
        return self.key

    async def commit(self):
        pass

    async def execute(self, _statement):
        pass

    @asynccontextmanager
    async def begin(self):
        yield self


async def test_open_protocol_and_aligned_audits_without_docker(tmp_path, monkeypatch):
    prefix, raw, digest = generate_service_key()
    admin = user("sys_admin")
    trace_id = uuid4().hex
    traceparent = f"00-{trace_id}-0123456789abcdef-01"
    kb_settings = KbSettings(log_dir=tmp_path, phoenix_enabled=False)
    settings = CollabSettings(
        log_dir=tmp_path,
        phoenix_enabled=False,
        kb_open_api_base_url=KB_URL,
        kb_service_api_key=raw,
    )
    collab, kb = create_collab(settings), create_kb(kb_settings)
    collab_db = MemorySession(actor=admin)
    kb_db = MemorySession(
        key=ServiceApiKey(
            id=uuid4(),
            name="cross-system",
            key_hash=digest,
            key_prefix=prefix,
            scopes=SCOPES,
            rate_limit_rpm=120,
            allowed_ips=[],
        )
    )
    for app, fixture in ((collab, collab_db), (kb, kb_db)):
        app.state.db = SimpleNamespace(session_factory=fixture)
        app.state.redis = MemoryRedis()
    kb.state.model_hub = None
    citation = CitationItem(
        index=1,
        chunk_id=uuid4(),
        document_id=uuid4(),
        document_title="Receiver measurements",
        page_no=3,
        bbox=[1, 2, 3, 4],
        section_path="Results",
        quote=METRIC_TEXT,
    )
    item = RetrievedChunk(
        **citation.model_dump(exclude={"index", "quote"}),
        content=METRIC_TEXT,
        chunk_index=0,
        content_type="text",
        doc_type="paper",
        venue="Signal Processing",
        published_year=None,
        doi=None,
        figure_oss_key=None,
        channels=["keyword"],
        scores=ChannelScores(rrf=1.0),
    )
    provenance = citation.model_dump(
        include={"chunk_id", "document_id", "document_title", "page_no", "bbox"}
    )
    verdict = VerifyClaimsResponse.model_validate(
        {
            "latency_ms": 2.5,
            "results": [
                {
                    "claim_id": "claim-1",
                    "text": CLAIM_TEXT,
                    "verdict": "conflicting_sources",
                    "confidence": 0.85,
                    "explanation": "The two papers measured different thresholds.",
                    "supporting_citations": [citation],
                    "contradicting_citations": [citation],
                    "conflicts": [
                        {
                            "metric_key": "receiver/threshold",
                            "subject_name": "receiver",
                            "predicate": "MEASURES",
                            "object_name": "threshold",
                            "severity": "medium",
                            "side_a": {
                                "triple_id": uuid4(),
                                "value": "45",
                                "unit": "dB",
                                "condition": "AWGN",
                                **provenance,
                            },
                            "side_b": {
                                "triple_id": uuid4(),
                                "value": "48",
                                "unit": "dB",
                                "condition": "fading",
                                **provenance,
                            },
                            "summary": "Thresholds differ by 3 dB.",
                        }
                    ],
                }
            ],
        }
    )

    async def retrieve(_sessions, _hub, data):
        return RetrieveResponse(
            query=data.query,
            normalized_query=data.query,
            matched_terms=["信号处理"],
            items=[item],
            graph_nodes=[],
            graph_edges=[],
            conflicts=[],
            reranked=False,
            channel_status={"keyword": "ok", "vector": "unconfigured"},
            latency_ms=2.0,
            channel_latencies_ms={"keyword": 2.0},
        )

    async def qa(_sessions, _hub, data):
        return QaResponse(
            query=data.query,
            answer=CLAIM_TEXT,
            citations=[citation],
            conflicts=[],
            retrieved=[item],
            synthesized_by="extractive_fallback",
            latency_ms=2.0,
        )

    async def verify(_sessions, _hub, data):
        (claim,) = data.claims
        assert claim.model_dump() == {
            "claim_id": "claim-1",
            "text": CLAIM_TEXT,
            "subject_name": "receiver",
            "object_name": "threshold",
            "claimed_value": "45",
            "claimed_unit": "dB",
        }
        return verdict

    monkeypatch.setattr(retrieval_routes, "hybrid_retrieve", retrieve)
    monkeypatch.setattr(retrieval_routes, "answer_kb_question", qa)
    monkeypatch.setattr(retrieval_routes, "verify_kb_claims", verify)

    transport = TracedTransport(kb)
    async with (
        httpx.AsyncClient(transport=transport) as network,
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=collab), base_url="http://collab"
        ) as browser,
    ):
        hub = ModelHub(
            settings, collab.state.db.session_factory, collab.state.redis, network
        )
        store = KBConnectionStore(settings, hub)
        client = KBClient(network, connections=store)
        collab.state.kb_connections = store
        collab.state.kb_client = client
        response = await browser.post(
            ADMIN_PATH + "/test", headers=headers(settings, admin, "probe", trace_id)
        )
        assert response.status_code == 200, response.text
        probe = response.json()
        assert probe["ok"] and probe["channel_status"]["keyword"] == "ok"
        assert probe["caller_trace"] == "probe" and probe["trace_id"] == trace_id
        invalid = await browser.put(
            ADMIN_PATH,
            headers=headers(settings, admin, "invalid", trace_id),
            json={"base_url": "ftp://kb", "api_key": {"secret": raw}},
        )
        assert invalid.status_code == 422 and raw not in invalid.text

        actor = PrincipalContext(
            admin.id, admin.username, admin.sys_role, uuid4(), "ws_owner"
        )
        hits = await client.retrieve(
            "信号处理指标",
            8,
            request_id="agent-request",
            traceparent=traceparent,
            principal=actor,
        )
        assert hits.items[0].quote == citation.quote
        answer = await client.qa(
            "What is the threshold?",
            8,
            request_id="agent-request",
            traceparent=traceparent,
            principal=actor,
        )
        assert answer.answer == CLAIM_TEXT
        result = await client.verify_claims(
            [
                ClaimInput(
                    claim_id="claim-1",
                    text=CLAIM_TEXT,
                    subject_name="receiver",
                    object_name="threshold",
                    claimed_value="45",
                    claimed_unit="dB",
                )
            ],
            request_id="agent-request",
            traceparent=traceparent,
            principal=actor,
        )
        observed = result.model_dump(mode="json", exclude={"degraded", "reason"})
        assert observed == verdict.model_dump(mode="json")

    assert len(transport.requests) == len(collab_db.audits) == len(kb_db.audits) == 4
    for outbound, sender, receiver in zip(
        transport.requests, collab_db.audits, kb_db.audits, strict=True
    ):
        assert outbound.headers["X-KB-API-Key"] == raw
        assert sender.details["caller_trace"] == outbound.headers["X-Caller-Trace"]
        assert sender.details["caller_trace"] == receiver.details["caller_trace"]
        assert sender.trace_id == receiver.trace_id == trace_id
        assert (
            sender.details["endpoint"] == receiver.details["path"] == outbound.url.path
        )
        assert sender.actor_user_id == actor.user_id
        assert receiver.actor_type == "service_key"
        workspace = (
            None if sender.action == "kb.connection.test" else actor.workspace_id
        )
        assert sender.workspace_id == workspace
        assert sender.details["status"] == 200 and sender.details["degraded"] is False
        assert sender.details["latency_ms"] >= 0 and raw not in str(sender.details)
    assert set(collab.state.redis.data.values()) == {b"null"}


async def test_library_routes_proxy_approved_literature_and_audit(tmp_path):
    actor = user("researcher")
    workspace_id, doc_id = uuid4(), uuid4()
    trace_id = uuid4().hex
    settings = CollabSettings(
        log_dir=tmp_path,
        phoenix_enabled=False,
        kb_open_api_base_url=KB_URL,
        kb_service_api_key="test-key",
    )
    collab = create_collab(settings)
    database = MemorySession(actor=actor)
    redis = MemoryRedis()
    collab.state.db = SimpleNamespace(session_factory=database)
    collab.state.redis = redis
    api = "/api/v1/library"
    collection = "/open/v1/kb/documents"
    doc = {
        "id": str(doc_id),
        "title": "Receiver measurements",
        "doc_type": "paper",
        "created_at": "2026-12-01T10:00:00Z",
        "updated_at": "2026-12-01T10:00:00Z",
    }

    def upstream(request: httpx.Request) -> httpx.Response:
        assert request.headers["X-KB-API-Key"] == "test-key"
        assert request.headers["X-Caller-Trace"] == "library-browser"
        assert request.headers["traceparent"].split("-")[1] == trace_id
        assert "X-Workspace-ID" not in request.headers
        path = request.url.path
        if path in {"/open/v1/kb/retrieve", "/open/v1/kb/qa"}:
            assert request.method == "POST"
            body = json.loads(request.content)
            expected = {"query": "receiver", "top_k": 8, "approved_only": True}
            if path.endswith("/retrieve"):
                assert body == {**expected, "doc_types": ["paper"]}
                return httpx.Response(
                    200, json={"items": [], "channel_status": {"keyword": "ok"}}
                )
            assert body == expected
            return httpx.Response(
                200, json={"answer": "Grounded answer", "citations": []}
            )
        assert request.method == "GET" and not request.content
        if path == collection:
            query = request.url.params
            if query.get("q") == "offline":
                return httpx.Response(503)
            if query.get("q") == "malformed":
                return httpx.Response(200, json={})
            assert dict(query) == {
                "q": "接收机",
                "doc_type": "paper",
                "page": "2",
                "page_size": "5",
            }
            return httpx.Response(200, json={"items": [doc], "total": 7})
        if path == f"{collection}/{doc_id}":
            return httpx.Response(200, json={**doc, "chunk_count": 12})
        if path == f"{collection}/{doc_id}/chunks":
            assert dict(request.url.params) == {
                "page": "2",
                "page_size": "3",
                "content_type": "formula",
                "page_no": "4",
            }
            item = {
                "id": str(uuid4()),
                "document_id": str(doc_id),
                "chunk_index": 3,
                "content_type": "formula",
                "page_no": 4,
                "content": "Signal power ratio",
                "latex_content": r"\frac{P_s}{P_n}",
            }
            return httpx.Response(200, json={"items": [item], "total": 5})
        return httpx.Response(404)

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as network,
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=collab), base_url="http://collab"
        ) as browser,
    ):
        hub = ModelHub(
            settings, collab.state.db.session_factory, collab.state.redis, network
        )
        store = KBConnectionStore(settings, hub)
        collab.state.kb_client = KBClient(network, connections=store)
        auth = {
            **headers(settings, actor, "library-browser", trace_id),
            "X-Workspace-ID": str(workspace_id),
        }
        auth_bad_workspace = {**auth, "X-Workspace-ID": "invalid"}
        for path in (
            "/documents",
            f"/documents/{doc_id}",
            f"/documents/{doc_id}/chunks",
        ):
            assert (await browser.get(api + path)).status_code == 401
        for path in ("/retrieve", "/qa"):
            assert (
                await browser.post(api + path, json={"query": "receiver"})
            ).status_code == 401

        response = await browser.get(
            f"{api}/documents",
            headers=auth,
            params={"q": "接收机", "doc_type": "paper", "page": 2, "page_size": 5},
        )
        assert response.status_code == 200
        data = response.json()
        assert data["items"][0]["id"] == str(doc_id)
        assert (data["total"], data["page"], data["page_size"], data["degraded"]) == (
            7,
            2,
            5,
            False,
        )
        response = await browser.get(
            f"{api}/documents/{doc_id}", headers=auth_bad_workspace
        )
        assert (
            response.status_code == 200
            and response.json()["document"]["chunk_count"] == 12
        )
        response = await browser.get(
            f"{api}/documents/{doc_id}/chunks",
            headers=auth,
            params={"content_type": "formula", "page_no": 4, "page": 2, "page_size": 3},
        )
        assert response.status_code == 200
        data = response.json()
        assert (data["page"], data["page_size"], data["total"]) == (2, 3, 5)
        assert data["items"][0]["latex_content"] == r"\frac{P_s}{P_n}"
        response = await browser.post(
            f"{api}/retrieve",
            headers=auth,
            json={"query": " receiver ", "doc_types": ["paper"]},
        )
        assert response.status_code == 200 and response.json()["channel_status"] == {
            "keyword": "ok"
        }
        response = await browser.post(
            f"{api}/qa", headers=auth, json={"query": "receiver"}
        )
        assert (
            response.status_code == 200
            and response.json()["answer"] == "Grounded answer"
        )
        assert (
            await browser.get(f"{api}/documents?page_size=101", headers=auth)
        ).status_code == 422

        missing = uuid4()
        for suffix in ("", "/chunks"):
            response = await browser.get(
                f"{api}/documents/{missing}{suffix}", headers=auth
            )
            assert response.status_code == 404
            assert response.json()["code"] == "LIBRARY_DOCUMENT_NOT_FOUND"
        for query, reason in [
            ("offline", "KB returned HTTP 503"),
            ("malformed", "KB response did not match its contract"),
        ]:
            response = await browser.get(
                f"{api}/documents", headers=auth, params={"q": query}
            )
            assert response.status_code == 200
            assert response.json()["degraded"] and response.json()["reason"] == reason

        client = KBClient(network)
        result = await client.list_documents(
            page=3, request_id="unconfigured", traceparent=None
        )
        assert result.degraded and result.page == 3 and not result.items

    assert [entry.action for entry in database.audits] == [
        f"kb.open_api.{action}"
        for action in (
            "documents_list",
            "documents_detail",
            "documents_chunks",
            "retrieve",
            "qa",
            "documents_detail",
            "documents_chunks",
            "documents_list",
            "documents_list",
        )
    ]
    assert all(
        entry.actor_user_id == actor.id and entry.trace_id == trace_id
        for entry in database.audits
    )
    assert [entry.workspace_id for entry in database.audits[:3]] == [
        workspace_id,
        None,
        workspace_id,
    ]
    assert [entry.details["status"] for entry in database.audits[-4:]] == [
        404,
        404,
        503,
        200,
    ]
    assert [entry.details["degraded"] for entry in database.audits[-4:]] == [
        False,
        False,
        True,
        True,
    ]


async def test_unconfigured_kb_does_not_block_drafting(monkeypatch):
    reference = {
        "document": {"paragraphs": [{"para_id": PARA, "text": "Receiver measurements"}]}
    }
    monkeypatch.setattr(modes, "_context", AsyncMock(return_value=reference))

    def reject_network(request):
        pytest.fail(f"Unexpected KB request to {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(reject_network)) as http:
        actor = PrincipalContext(uuid4(), "writer", "researcher", uuid4(), "ws_owner")
        tool_context = ToolContext(
            actor,
            uuid4(),
            1,
            "draft-offline",
            None,
            None,
            "live_preview",
            ToolServices(Mock(), Mock(), Mock(), KBClient(http), Mock()),
        )
        state = CollabAgentState(
            agent_mode="drafting",
            messages=[
                StreamMessage(
                    type="human", content="Draft the signal processing results"
                )
            ],
        )
        await modes.run_mode(
            DeterministicModel(role="ws_owner"), state, tool_context.config(), uuid4()
        )
    assert state.pending_doc_ops[0].para_id == PARA
    assert "not configured" in (state.kb_degraded_reason or "")
    assert state.citations == [] and reference["kb_evidence"] == []


@pytest.fixture(scope="module")
def cross_kb_settings(request):
    kb = get_kb_settings()
    collab = get_collab_settings()
    for dsn in (
        collab.migration_database_url,
        kb.migration_database_url,
        collab.redis_url,
        kb.redis_url,
    ):
        url = make_url(dsn)
        if url.host is not None:
            port = url.port or (6379 if url.drivername == "redis" else 5432)
            try:
                with socket.create_connection((url.host, port), timeout=1):
                    pass
            except OSError:
                pytest.skip(
                    f"PostgreSQL/Redis integration service unavailable at {url.host}:{port}"
                )
    # Ensure the existing Collab migration/RLS fixture runs after the socket check.
    request.getfixturevalue("collab_db_settings")
    migration = make_url(kb.migration_database_url)
    runtime = make_url(kb.database_url)
    assert runtime.username == "app_user" and runtime.host == migration.host
    name = f"kb_cross_system_test_{uuid4().hex}"
    maintenance = migration.set(database="postgres")
    target = migration.set(database=name)
    asyncio.run(execute_ddl(maintenance, f"CREATE DATABASE {name}"))
    try:
        asyncio.run(
            execute_ddl(
                target,
                "CREATE EXTENSION pgroonga",
                "CREATE EXTENSION vector",
                "CREATE EXTENSION age",
                "GRANT USAGE ON SCHEMA ag_catalog TO app_user",
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user",
            )
        )
        config = Config(
            Path(__file__).resolve().parents[2] / "kb-server" / "alembic.ini"
        )
        migration_url = target.render_as_string(hide_password=False)
        config.set_main_option("sqlalchemy.url", migration_url.replace("%", "%%"))
        command.upgrade(config, "head")
        yield kb.model_copy(
            update={
                "kb_database_url": runtime.set(database=name).render_as_string(
                    hide_password=False
                ),
                "kb_migration_database_url": migration_url,
                "bootstrap_admin_username": "",
                "bootstrap_admin_password": "",
                "phoenix_enabled": False,
            }
        )
    finally:
        asyncio.run(execute_ddl(maintenance, f"DROP DATABASE {name}"))


class OfflineKBModels:
    async def get_embeddings(self, _slot):
        return self

    async def aembed_query(self, _query):
        return VECTOR

    async def rerank(self, *_args, **_kwargs):
        raise HTTPException(404)

    async def get_chat_model(self, _slot):
        return self

    def with_structured_output(self, schema):
        async def invoke(messages):
            assert CLAIM_TEXT in messages[-1][1]
            return schema(
                verdict="supported",
                confidence=1.0,
                explanation="The cited receiver measurement reports 45 dB.",
                supporting_indices=[1],
                contradicting_indices=[],
            )

        return SimpleNamespace(ainvoke=invoke)


async def test_real_postgres_redis_m2m(cross_kb_settings, infrastructure_api, tmp_path):
    api = infrastructure_api
    collab = api.app
    collab_store = collab.state.kb_connections
    collab_store.settings = api.settings.model_copy(
        update={"kb_open_api_base_url": KB_URL, "kb_service_api_key": ""}
    )
    admin, auditor, issuer = user("sys_admin"), user("auditor"), user("kb_admin")
    trace_id = uuid4().hex
    admin_headers = headers(api.settings, admin, "probe-current", trace_id)
    auditor_headers = headers(api.settings, auditor, "auditor", trace_id)
    kb_settings = cross_kb_settings.model_copy(
        update={
            "log_dir": tmp_path / "kb-logs",
            "local_storage_dir": tmp_path / "kb-objects",
        }
    )
    kb = create_kb(kb_settings)
    transport = TracedTransport(kb)

    async def resolve_model(actor, _thinking):
        return DeterministicModel(role=actor.ws_role)

    def sidecar(_request):
        return httpx.Response(
            200,
            json={
                "paragraphs": [
                    {"para_id": PARA, "heading_level": 1, "text": METRIC_TEXT}
                ]
            },
        )

    async with (
        kb.router.lifespan_context(kb),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=kb), base_url=KB_URL
        ) as kb_admin,
        httpx.AsyncClient(transport=transport) as network,
        httpx.AsyncClient(transport=httpx.MockTransport(sidecar)) as docx,
    ):
        kb.state.model_hub = OfflineKBModels()
        collab.state.agent_runtime.model_resolver = resolve_model
        collab.state.kb_client = KBClient(network, connections=collab_store)
        collab.state.sidecar_client = SidecarClient(docx, "http://sidecar", "test")
        async with collab.state.db.session_factory.begin() as session:
            session.add_all([admin, auditor])
        async with kb.state.db.session_factory.begin() as session:
            document = KbDocument(
                id=uuid4(),
                title="Receiver signal processing measurements",
                doc_type="paper",
                sha256=uuid4().hex,
                parse_status="parsed",
                review_status="approved",
            )
            chunk = KbDocumentChunk(
                id=uuid4(),
                document_id=document.id,
                chunk_index=0,
                content_type="text",
                section_path="Results",
                content=METRIC_TEXT,
                page_no=1,
                embedding=VECTOR,
            )
            session.add_all([issuer, document])
            await session.flush()
            session.add(chunk)

        receipt = await kb_admin.post(
            "/api/v1/admin/service-keys",
            headers=headers(kb_settings, issuer, "issue", trace_id),
            json={"name": "Collab Phase 5", "scopes": SCOPES},
        )
        assert receipt.status_code == 201, receipt.text
        raw = receipt.json()["api_key"]
        issued = receipt.json()["key"]
        await collab_store.invalidate()
        try:
            assert (await collab_store.resolve()).source == "unconfigured"
            assert await collab_store.redis.get(collab_store.cache_key) == b"null"
            payload = {"base_url": KB_URL, "api_key": raw, "timeout_seconds": 31}
            denied = await api.client.get(
                ADMIN_PATH, headers=api.headers(api.workspace.owner)
            )
            assert denied.status_code == 403
            for method, path, body in (
                ("PUT", ADMIN_PATH, payload),
                ("POST", ADMIN_PATH + "/test", None),
                ("DELETE", ADMIN_PATH, None),
            ):
                denied = await api.client.request(
                    method, path, headers=auditor_headers, json=body
                )
                assert denied.status_code == 403
            saved = await api.client.put(
                ADMIN_PATH, headers=admin_headers, json=payload
            )
            assert saved.status_code == 200 and raw not in saved.text, saved.text
            assert saved.json()["source"] == "database"
            assert saved.json()["key_prefix"] == issued["key_prefix"]
            assert saved.json()["timeout_seconds"] == 31
            assert await collab_store.redis.get(collab_store.cache_key) is None

            probe = await api.client.post(ADMIN_PATH + "/test", headers=admin_headers)
            assert probe.status_code == 200 and probe.json()["ok"], probe.text
            assert probe.json()["caller_trace"] == "probe-current"
            assert probe.json()["trace_id"] == trace_id
            temporary = await api.client.post(
                ADMIN_PATH + "/test",
                headers=admin_headers | {"X-Request-ID": "probe-temporary"},
                json={"api_key": generate_service_key()[1]},
            )
            assert temporary.json()["status_code"] == 401
            view = await api.client.get(ADMIN_PATH, headers=auditor_headers)
            assert view.status_code == 200 and raw not in view.text
            assert view.json()["last_test_ok"] is True
            assert view.json()["probe_history"][0]["temporary"] is True

            run_api = RunAPI(api, [])
            doc_id = await run_api.document()
            owner = api.workspace.owner
            for mode, prompt in (
                ("drafting", "撰写接收机信号处理指标"),
                ("review", "核验测量结果"),
            ):
                thread = await run_api.thread(mode, doc_id)
                caller = f"cross-{mode}"
                ran = await api.client.post(
                    thread + "/runs/stream",
                    headers=api.headers(owner)
                    | headers(api.settings, owner, caller, trace_id),
                    json={"prompt": prompt},
                )
                assert ran.status_code == 200, ran.text
                state = final_value(decode(ran.text))
                assert not state["kb_degraded_reason"] and state["citations"]
                assert state["citations"][0]["chunk_id"] == str(chunk.id)
                request_body = json.loads(transport.requests[-1].content)
                if mode == "drafting":
                    assert state["pending_doc_ops"][0]["para_id"] == PARA
                    assert prompt in request_body["query"]
                    assert METRIC_TEXT in request_body["query"]
                else:
                    assert state["review_findings"][-1]["verdict"] == "supported"
                    assert request_body["claims"] == [
                        {"claim_id": "claim-1", "text": CLAIM_TEXT}
                    ]

            async with collab.state.db.session_factory() as session:
                stored = await session.get(KBConnection, "default")
                assert stored is not None and stored.api_key_encrypted
                encrypted = stored.api_key_encrypted
                assert encrypted != raw
                assert (
                    collab_store.hub.cipher.decrypt(encrypted.encode()).decode() == raw
                )
                sender = (
                    await session.scalars(
                        select(AuditLog).where(AuditLog.trace_id == trace_id)
                    )
                ).all()
            cached = await collab_store.redis.get(collab_store.cache_key)
            assert cached is not None and raw.encode() not in cached
            async with kb.state.db.session_factory() as session:
                receiver = (
                    await session.scalars(
                        select(AuditLog).where(
                            AuditLog.resource_id == issued["id"],
                            AuditLog.actor_type == "service_key",
                        )
                    )
                ).all()
            expected = {
                "probe-current": ("kb.connection.test", "open_api.kb.retrieve"),
                "cross-drafting": ("kb.open_api.retrieve", "open_api.kb.retrieve"),
                "cross-review": (
                    "kb.open_api.verify_claims",
                    "open_api.kb.verify_claims",
                ),
            }
            assert {log.details["caller_trace"] for log in receiver} == expected.keys()
            for right in receiver:
                caller = right.details["caller_trace"]
                app_action, kb_action = expected[caller]
                (left,) = [
                    row
                    for row in sender
                    if row.action == app_action
                    and row.details["caller_trace"] == caller
                ]
                assert left.trace_id == right.trace_id == trace_id
                assert right.action == kb_action
                assert left.details["endpoint"] == right.details["path"]
                assert (
                    left.details["degraded"] is False and left.details["status"] == 200
                )
                assert left.details["latency_ms"] >= 0
                is_probe = caller == "probe-current"
                assert left.actor_user_id == (admin.id if is_probe else owner.id)
                assert left.workspace_id == (None if is_probe else api.workspace.team)
            assert all(raw not in str(log.details) for log in [*sender, *receiver])

            disabled = await api.client.put(
                ADMIN_PATH,
                headers=admin_headers,
                json={"base_url": KB_URL, "enabled": False},
            )
            assert disabled.status_code == 200 and disabled.json()["has_api_key"]
            assert not disabled.json()["enabled"]
            assert disabled.json()["last_tested_at"] is None
            async with collab.state.db.session_factory() as session:
                row = await session.get(KBConnection, "default")
                assert row is not None and row.api_key_encrypted == encrypted
            effective = await collab_store.resolve()
            assert effective.unavailable_reason == "KB connection is disabled"
            collab_store.settings = collab_store.settings.model_copy(
                update={"kb_service_api_key": raw}
            )
            deleted = await api.client.delete(ADMIN_PATH, headers=admin_headers)
            assert deleted.status_code == 204
            assert (await collab_store.resolve()).source == "env"
            fallback = await api.client.get(ADMIN_PATH, headers=auditor_headers)
            assert fallback.json()["source"] == "env"
            async with collab.state.db.session_factory() as session:
                assert await session.scalar(
                    select(AuditLog).where(AuditLog.action == "kb.connection.delete")
                )
        finally:
            await collab_store.invalidate()
            await kb.state.redis.delete(f"kb:ratelimit:service_key:{issued['id']}")
