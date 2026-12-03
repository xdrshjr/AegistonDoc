import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from hashlib import sha256
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from collab_server.kb_client import KBClient
from collab_server.models import Document
from collab_server.sidecar_client import SidecarClient
from psycopg.errors import StringDataRightTruncation
from shared_py.db.models import AiModelSlot, AuditLog
from shared_py.db.session import rls_session_scope
from shared_py.storage import ObjectStorage
from sqlalchemy import delete, select
from test_agents import PARA, DeterministicModel

THREADS = "/api/v1/threads"
DOCUMENTS = "/api/v1/documents"


@dataclass(frozen=True)
class RunAPI:
    api: Any
    calls: list[str]

    async def thread(self, mode="chat", document_id=None):
        r = await self.api.client.post(
            THREADS,
            headers=self.api.headers(self.api.workspace.owner),
            json={
                "title": "Research thread",
                "agent_mode": mode,
                "document_id": document_id,
            },
        )
        assert r.status_code == 201, r.text
        return f"{THREADS}/{r.json()['id']}"

    async def document(self):
        app = self.api.app
        owner = self.api.workspace.owner
        r = await self.api.client.post(
            DOCUMENTS,
            headers=self.api.headers(owner),
            json={"title": "Paper", "defer_upload": True},
        )
        assert r.status_code == 201, r.text
        doc_id = UUID(r.json()["id"])
        key = f"test/{doc_id}.docx"
        async with rls_session_scope(app.state.db.session_factory, owner.id) as session:
            doc = await session.get(Document, doc_id)
            assert doc is not None
            meta = await app.state.storage.put_bytes(
                key, b"original", content_type="application/octet-stream"
            )
            doc.storage_key, doc.content_sha256, doc.size_bytes, doc.version = (
                key,
                meta.sha256,
                meta.size_bytes,
                1,
            )
        return str(doc_id)

    async def stream(self, path, *, user=None, **payload):
        response = await self.api.client.post(
            path + "/runs/stream",
            headers=self.api.headers(user or self.api.workspace.owner)
            | {"X-Request-ID": "run-test"},
            json=payload,
        )
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-cache"
        return decode(response.text)


def decode(sse):
    events = []
    for frame in sse.strip().split("\n\n"):
        if not frame or frame.startswith(":"):
            continue
        frame_id, name, data = frame.splitlines()
        events.append((frame_id[4:], name[7:], json.loads(data[6:])))
    return events


def final_value(events):
    assert events[-1][1] == "end", events
    return [value for _, event, value in events if event == "values"][-1]


@pytest_asyncio.fixture
async def run_api(infrastructure_api) -> AsyncIterator[RunAPI]:
    api = infrastructure_api
    app = api.app
    calls: list[str] = []
    citation = {
        "index": 1,
        "chunk_id": str(uuid4()),
        "document_id": str(uuid4()),
        "document_title": "Peer-reviewed acoustics study",
        "page_no": 4,
        "quote": "The threshold is 40 dB",
    }
    storage: ObjectStorage = app.state.storage

    async def upstream(request: httpx.Request):
        endpoint = request.url.path.rsplit("/", 1)[-1]
        calls.append(endpoint)
        body = json.loads(request.content)
        assert request.headers["traceparent"].startswith("00-")
        if endpoint == "inspect":
            assert await storage.head(body["storage_key"]) is not None
            return httpx.Response(
                200,
                json={
                    "paragraphs": [{"para_id": PARA, "text": "The threshold is 45 dB"}]
                },
            )
        if endpoint == "apply-ops":
            assert body["track_changes"] is True
            original = await storage.get_bytes(body["storage_key"])
            meta = await storage.put_bytes(
                body["output_storage_key"],
                original + b":revised",
                content_type="application/octet-stream",
            )
            return httpx.Response(
                200,
                json={
                    "storage_key": meta.key,
                    "sha256": meta.sha256,
                    "size_bytes": meta.size_bytes,
                    "applied_op_ids": [op["op_id"] for op in body["ops"]],
                },
            )
        assert request.headers["X-KB-API-Key"] == "test-kb"
        assert request.headers["X-Caller-Trace"] == "run-test"
        if endpoint == "retrieve":
            return httpx.Response(
                200, json={"items": [citation | {"content": citation["quote"]}]}
            )
        if endpoint == "qa":
            return httpx.Response(
                200, json={"answer": "The threshold is 40 dB.", "citations": [citation]}
            )
        assert endpoint == "verify-claims"
        assert body == {
            "claims": [{"claim_id": "claim-1", "text": "The threshold is 45 dB"}]
        }
        return httpx.Response(
            200,
            json={
                "latency_ms": 1.0,
                "results": [
                    {
                        "claim_id": "claim-1",
                        "text": "The threshold is 45 dB",
                        "verdict": "contradicted",
                        "confidence": 1.0,
                        "conflicts": [],
                        "explanation": "The source reports 40 dB.",
                        "supporting_citations": [],
                        "contradicting_citations": [citation],
                    }
                ],
            },
        )

    async def model(actor, thinking):
        return DeterministicModel(role=actor.ws_role)

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as http:
        app.state.model_hub = None
        app.state.agent_runtime.model_resolver = model
        app.state.kb_client = KBClient(http, "http://kb", "test-kb")
        app.state.sidecar_client = SidecarClient(http, "http://sidecar", "secret")
        yield RunAPI(api, calls)


async def test_planner_pause_resume_and_viewer_isolation(run_api: RunAPI):
    api = run_api.api
    owner = api.workspace.owner
    viewer = api.workspace.viewer
    path = await run_api.thread("planner")
    paused = await run_api.stream(
        path, input={"messages": [{"role": "user", "content": "Plan a paper"}]}
    )
    state = final_value(paused)
    assert state["interrupt"]["kind"] == "outline_confirm"
    assert state["__interrupt__"][0]["value"] == state["interrupt"]
    assert state["todos"][0]["status"] == "pending"
    assert any(
        event == "updates" and "__interrupt__" in data for _, event, data in paused
    )
    assert (
        await api.client.get(path + "/state", headers=api.headers(owner))
    ).json() == state
    actor = api.principal(owner, "ws_owner")
    assert (await api.memory.list_files(actor)) == []
    rejected = await api.client.post(
        path + "/runs/stream",
        headers=api.headers(owner),
        json={"prompt": "start again"},
    )
    assert rejected.status_code == 409

    resumed = final_value(
        await run_api.stream(
            path,
            command={
                "resume": {
                    "approved": True,
                    "outline_markdown": "# Confirmed outline",
                    "feedback": "Add a comparison",
                }
            },
        )
    )
    assert resumed["interrupt"] is None and resumed["outline_confirmed"]
    assert resumed["todos"][0]["status"] == "in_progress"
    assert (
        await api.memory.read_file(actor, "/outline.md")
    ).content_markdown == "# Confirmed outline"

    viewer_events = await run_api.stream(
        path, user=viewer, prompt="Private viewer plan", commit_mode="sidecar_commit"
    )
    assert viewer_events[0][2]["commit_mode"] == "live_preview"
    waiting = final_value(viewer_events)
    assert waiting["interrupt"]["kind"] == "outline_confirm"
    interrupt_id = waiting["__interrupt__"][0]["id"]
    viewer_state = final_value(
        await run_api.stream(
            path,
            user=viewer,
            command={
                "resume": {
                    interrupt_id: {
                        "approved": True,
                        "outline_markdown": "# Viewer local outline",
                    },
                }
            },
        )
    )
    assert viewer_state["outline_confirmed"]
    assert (
        await api.memory.read_file(actor, "/outline.md")
    ).content_markdown == "# Confirmed outline"
    assert (
        await api.client.get(path + "/state", headers=api.headers(owner))
    ).json() == resumed
    assert (
        await api.client.get(
            path + "/stream",
            headers=api.headers(owner) | {"Last-Event-ID": viewer_events[0][0]},
        )
    ).status_code == 410


async def test_research_and_three_review_dimensions(run_api: RunAPI):
    research = final_value(
        await run_api.stream(
            await run_api.thread("research"), prompt="Acoustics threshold"
        )
    )
    assert [item["index"] for item in research["citations"]] == [1]
    assert research["research_notes"] == "Research notes [1]"
    assert run_api.calls == ["retrieve", "qa"]

    doc_id = await run_api.document()
    path = await run_api.thread("review", doc_id)
    result = final_value(await run_api.stream(path, prompt="Review this paper"))
    assert [finding["dimension"] for finding in result["review_findings"]] == [
        "language",
        "logic",
        "fact",
    ]
    fact = result["review_findings"][-1]
    assert fact["verdict"] == "contradicted" and fact["citations"][0]["page_no"] == 4
    assert {op["op"] for op in result["pending_doc_ops"]} == {
        "replace_paragraph",
        "add_comment",
    }
    assert run_api.calls[-2:] == ["inspect", "verify-claims"]


async def test_drafting_preview_lease_conflict_and_sidecar_commit(run_api: RunAPI):
    api = run_api.api
    doc_id = await run_api.document()
    path = await run_api.thread("drafting", doc_id)
    doc_url = f"{DOCUMENTS}/{doc_id}"
    owner, editor = api.headers(api.workspace.owner), api.headers(api.workspace.editor)
    preview = final_value(await run_api.stream(path, prompt="Draft a revision"))
    assert preview["pending_doc_ops"][0]["para_id"] == PARA
    assert preview["messages"][-1]["type"] == "ai"
    assert preview["messages"][-1]["content"].startswith("已生成 1 条文档修订建议")
    assert [item["index"] for item in preview["citations"]] == [1]
    assert run_api.calls == ["inspect", "retrieve"]

    lease = await api.client.post(doc_url + "/lease", headers=editor, json={})
    assert lease.status_code == 200, lease.text
    conflict = await run_api.stream(
        path, prompt="Draft and save", commit_mode="sidecar_commit"
    )
    assert (
        conflict[-1][1] == "error"
        and conflict[-1][2]["error"] == "DOCUMENT_LEASE_CONFLICT"
    )
    assert "apply-ops" not in run_api.calls
    assert (await api.client.get(doc_url, headers=owner)).json()["version"] == 1
    ended = await api.client.delete(
        doc_url + "/lease",
        headers=editor
        | {
            "X-Document-Lease-Token": lease.json()["lease_token"],
        },
    )
    assert ended.status_code == 204, ended.text

    committed = await run_api.stream(
        path, prompt="Draft and save", commit_mode="sidecar_commit"
    )
    assert not final_value(committed)["pending_doc_ops"]
    result = next(
        data
        for _, event, data in committed
        if event == "custom" and data["kind"] == "doc_ops_committed"
    )
    assert len(result["applied_op_ids"]) == 1 and result["version"] == 2
    document = (await api.client.get(doc_url, headers=owner)).json()
    assert document["version"] == 2 and document["lease"] is None
    assert document["size_bytes"] == len(b"original:revised")
    assert document["content_sha256"] == sha256(b"original:revised").hexdigest()
    async with rls_session_scope(
        api.workspace.db.session_factory, api.workspace.owner.id
    ) as session:
        saved = await session.get(Document, UUID(doc_id))
        assert saved and saved.applied_op_ids == result["applied_op_ids"]
        event = await session.scalar(
            select(AuditLog).where(
                AuditLog.resource_id == doc_id,
                AuditLog.action == "document.agent.apply_ops",
            )
        )
        assert event and event.details["op_ids"] == saved.applied_op_ids


async def test_disconnect_then_replay_chat_stream(run_api: RunAPI):
    api = run_api.api
    path = await run_api.thread()
    endpoint = path + "/runs/stream"
    headers = api.headers(api.workspace.owner)
    disconnected = asyncio.Event()
    sent = False
    cursor = ""

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {
                "type": "http.request",
                "body": json.dumps(
                    {
                        "input": {"prompt": "Discuss scientific writing"},
                        "config": {
                            "configurable": {"thread_id": path.rsplit("/", 1)[-1]}
                        },
                        "streamSubgraphs": False,
                    }
                ).encode(),
            }
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal cursor
        if message["type"] == "http.response.start":
            assert message["status"] == 200
        elif not disconnected.is_set():
            cursor = decode(message["body"].decode())[0][0]
            disconnected.set()

    await asyncio.wait_for(
        api.app(
            {
                "type": "http",
                "method": "POST",
                "path": endpoint,
                "root_path": "",
                "query_string": b"",
                "scheme": "http",
                "server": ("test", 80),
                "client": ("test", 12345),
                "headers": [
                    (key.lower().encode(), value.encode())
                    for key, value in (
                        headers | {"Content-Type": "application/json"}
                    ).items()
                ],
                "asgi": {"version": "3.0", "spec_version": "2.3"},
            },
            receive,
            send,
        ),
        10,
    )
    assert cursor and disconnected.is_set()
    replay = await asyncio.wait_for(
        api.client.get(path + "/stream", headers=headers | {"Last-Event-ID": cursor}),
        10,
    )
    events = decode(replay.text)
    assert cursor not in {part[0] for part in events}
    assert any(
        event == "messages/partial" and data[0]["content"] == "Academ"
        for _, event, data in events
    )
    deltas = [data for _, event, data in events if event == "messages"]
    assert "".join(message["content"] for message, _ in deltas) == "Academic discussion"
    complete = next(data for _, event, data in events if event == "messages/complete")
    assert all(message["id"] == complete[0]["id"] for message, _ in deltas)
    assert complete[0]["content"] == "Academic discussion"
    state = final_value(events)
    assert state["messages"][-1] == complete[0]
    assert (await api.client.get(path + "/state", headers=headers)).json() == state


async def test_chat_run_uses_legacy_slot_as_global_model(
    infrastructure_api, monkeypatch
):
    api = infrastructure_api
    hub = api.app.state.model_hub
    run_api = RunAPI(api, [])
    frames = await run_api.stream(await run_api.thread(), prompt="Discuss the paper")
    assert frames[-1][1:] == (
        "error",
        {
            "error": "MODEL_NOT_CONFIGURED",
            "message": "No global chat model is configured",
            "status": 404,
        },
    )

    slot = AiModelSlot(
        slot_key="agent_main",
        slot_type="chat",
        provider="vllm",
        model_name="legacy-chat",
        base_url="http://model.test/v1",
    )
    async with hub.sessions.begin() as session:
        session.add(slot)

    def init_chat_model(**options):
        assert options["model"] == "legacy-chat"
        return DeterministicModel(role="ws_owner")

    monkeypatch.setattr("shared_py.ai_hub.init_chat_model", init_chat_model)
    try:
        frames = await run_api.stream(
            await run_api.thread(), prompt="Discuss the paper"
        )
        assert final_value(frames)["messages"][-1]["content"] == "Academic discussion"
        async with hub.sessions.begin() as session:
            slot.enabled = False
            session.add(slot)
        frames = await run_api.stream(
            await run_api.thread(), prompt="Discuss the paper"
        )
        assert frames[-1][1:] == (
            "error",
            {
                "error": "MODEL_DISABLED",
                "message": "All configured chat models are disabled",
                "status": 409,
            },
        )
    finally:
        async with hub.sessions.begin() as session:
            await session.execute(
                delete(AiModelSlot).where(AiModelSlot.slot_key == "agent_main")
            )


async def test_chat_reads_workspace_memory_through_agent_tool(run_api: RunAPI):
    api = run_api.api
    owner = api.principal(api.workspace.owner, "ws_owner")
    await api.memory.write_file(owner, "/outline.md", "# Existing outline")
    frames = await run_api.stream(
        await run_api.thread(),
        user=api.workspace.viewer,
        prompt="Read stored outline with a tool",
    )
    assert final_value(frames)["messages"][-1]["content"] == "# Existing outline"


async def test_review_decisions_audit_and_search(run_api: RunAPI):
    api = run_api.api
    doc_id = await run_api.document()
    path = f"{DOCUMENTS}/{doc_id}/review-decisions"
    owner = api.workspace.owner
    editor = api.workspace.editor
    note = "Prefer citations from controlled experiments"
    accepted = {
        "decision": "accept",
        "op_id": "op-1",
        "category": "fact",
        "preference_note": note,
    }
    rejected = {
        "decision": "reject",
        "revision_id": "2",
        "category": "logic",
        "rationale": "The premise is already supported",
    }
    assert (
        await api.client.post(
            path, headers=api.headers(api.workspace.viewer), json=accepted
        )
    ).status_code == 403
    assert (
        await api.client.post(
            path, headers=api.headers(owner), json={"decision": "reject"}
        )
    ).status_code == 422
    assert (
        await api.client.post(path, headers=api.headers(owner), json=accepted)
    ).status_code == 204
    assert (
        await api.client.post(path, headers=api.headers(editor), json=rejected)
    ).status_code == 204
    async with rls_session_scope(api.workspace.db.session_factory, owner.id) as session:
        logs = (
            await session.scalars(
                select(AuditLog).where(
                    AuditLog.resource_id == doc_id,
                    AuditLog.action == "document.review.decision",
                )
            )
        ).all()
        assert {row.details["decision"] for row in logs} == {"accept", "reject"}
    owner_context = api.principal(owner, "ws_owner")
    editor_context = api.principal(editor, "ws_editor")
    memories = await api.memory.search_preferences(
        owner_context, "controlled experiments"
    )
    assert [pref.content_markdown for pref in memories] == [note]
    item = await api.memory.get_preference(owner_context, memories[0].key)
    assert item is not None and item.value["content_markdown"] == note
    assert (
        await api.memory.search_preferences(editor_context, "controlled experiments")
        == []
    )
    assert (await api.memory.search_preferences(editor_context, "premise"))[
        0
    ].content_markdown == rejected["rationale"]


async def test_preference_rolls_back_on_review_audit_failure(run_api: RunAPI):
    api = run_api.api
    actor = api.principal(api.workspace.owner, "ws_owner")
    invalid_audit = AuditLog(
        actor_user_id=actor.user_id,
        actor_type="user",
        action="document.review.decision",
        resource_type="document",
        resource_id="x" * 129,
        workspace_id=actor.workspace_id,
        details={},
    )
    with pytest.raises(StringDataRightTruncation):
        await api.memory.write_preference(
            actor,
            "review-rollback",
            "Rollback example preference",
            audit_record=invalid_audit,
        )
    assert await api.memory.get_preference(actor, "review-rollback") is None
    assert (
        await api.memory.search_preferences(actor, "Rollback example preference") == []
    )
