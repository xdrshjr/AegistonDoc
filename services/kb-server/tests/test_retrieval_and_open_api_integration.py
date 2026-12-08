from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from kb_server.graph_store import remove_unused_edges, upsert_triple_in_graph
from kb_server.models import (
    KB_EMBEDDING_DIM,
    KbConflict,
    KbDocument,
    KbDocumentChunk,
    KbTriple,
)
from kb_server.rag_qa import ClaimVerdictLLM, GroundedAnswerOutput
from openai import OpenAIError
from shared_py.db.models import AuditLog
from shared_py.model_slots import RerankItem
from sqlalchemy import delete, select

INTERNAL = "/api/v1/kb"
OPEN = "/open/v1/kb"
PDF = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
FIGURE = b'<svg xmlns="http://www.w3.org/2000/svg"><rect width="32" height="16"/></svg>'
FORMULA = r"\frac{P_s}{P_n}"
BBOX = [12.0, 21.0, 120.0, 164.0]
VECTOR = [1.0] + [0.0] * (KB_EMBEDDING_DIM - 1)


class OfflineHub:
    def __init__(self):
        self.chat_slots = []
        self.rerank_inputs = []

    async def get_embeddings(self, slot_key):
        assert slot_key == "embedding"
        return self

    async def aembed_query(self, query):
        assert query
        return VECTOR

    async def rerank(self, query, docs, *, top_n, slot_key):
        assert slot_key == "reranker"
        self.rerank_inputs.append((query, docs))
        order = sorted(range(len(docs)), key=lambda index: FORMULA not in docs[index])
        return [
            RerankItem(
                index=index, relevance_score=1 - rank * 0.1, document=docs[index]
            )
            for rank, index in enumerate(order[:top_n])
        ]

    async def get_chat_model(self, slot_key):
        self.chat_slots.append(slot_key)
        if slot_key == "kb_chat":
            raise HTTPException(404)
        assert slot_key == "kg_extract"
        return self

    def with_structured_output(self, schema):
        async def invoke(messages):
            assert "[1]" in messages[1][1]
            if schema is GroundedAnswerOutput:
                return schema(
                    answer="The first paper reports 62 dB [1] [999].",
                    citation_indices=[1, 1, -2, 999],
                )
            assert schema is ClaimVerdictLLM
            return schema(
                verdict="insufficient_evidence",
                confidence=0.0,
                explanation="The passages do not address this statement.",
                supporting_indices=[],
                contradicting_indices=[],
            )

        return SimpleNamespace(ainvoke=invoke)


@pytest.fixture
async def literature(service):
    app, _, _ = service
    app.state.model_hub = OfflineHub()
    storage = app.state.storage
    files = []
    for index in range(2):
        pdf_key = f"kb/papers/{index}.pdf"
        figure_key = f"kb/papers/{index}/block.svg"
        await storage.put_bytes(pdf_key, PDF, content_type="application/pdf")
        await storage.put_bytes(figure_key, FIGURE, content_type="image/svg+xml")
        files.append((pdf_key, figure_key))
    sessions = app.state.db.session_factory
    async with sessions.begin() as session:
        docs, chunks = [], []
        for index, (pdf_key, figure_key) in enumerate(files):
            doc = KbDocument(
                title=["AD9361 OFDM measurements", "Independent receiver results"][
                    index
                ],
                doc_type=["paper", "standard"][index],
                venue="Signal Processing",
                published_year=2026,
                doi=f"10.1000/{index}",
                sha256=uuid4().hex,
                file_name=f"receiver-{index}.pdf",
                oss_key=pdf_key,
                parse_status="parsed",
                review_status="approved",
            )
            session.add(doc)
            await session.flush()
            chunk = KbDocumentChunk(
                document_id=doc.id,
                chunk_index=0,
                content_type=["formula", "figure"][index],
                section_path="Results / Receiver",
                page_no=4 + index,
                bbox=BBOX,
                figure_oss_key=figure_key,
                embedding=VECTOR,
                embedding_model=["current-model", "old-model"][index],
                content=[
                    "AD9361 uses OFDM. The receiver reports 信噪比 of 62 dB and BER of 2%.",
                    "The OFDM receiver reports an SNR of 48 dB.",
                ][index],
                latex_content=FORMULA if index == 0 else None,
            )
            session.add(chunk)
            await session.flush()
            docs.append(doc)
            chunks.append(chunk)

        async def add_triple(
            index, source, source_type, predicate, target, target_type, **fields
        ):
            edge_id = await upsert_triple_in_graph(
                session, source, source_type, predicate, target, target_type
            )
            triple = KbTriple(
                document_id=docs[index].id,
                chunk_id=chunks[index].id,
                subject_name=source,
                subject_type=source_type,
                predicate=predicate,
                object_name=target,
                object_type=target_type,
                age_edge_id=edge_id,
                page_no=chunks[index].page_no,
                bbox=BBOX,
                review_status=fields.pop("review_status", "approved"),
                **fields,
            )
            session.add(triple)
            await session.flush()
            return triple

        uses = await add_triple(0, "AD9361", "Device", "USES", "OFDM", "Algorithm")
        first = await add_triple(
            0,
            "OFDM",
            "Algorithm",
            "ACHIEVES",
            "信噪比",
            "Metric",
            metric_value="62",
            metric_unit="dB",
            condition="AWGN",
        )
        second = await add_triple(
            1,
            "OFDM",
            "Algorithm",
            "ACHIEVES",
            "信噪比",
            "Metric",
            metric_value="48",
            metric_unit="dB",
            condition="fading",
            review_status="pending",
        )
        await add_triple(
            0,
            "OFDM",
            "Algorithm",
            "MEASURES",
            "误码率",
            "Metric",
            metric_value="2",
            metric_unit="%",
            condition="AWGN",
        )
        await add_triple(
            0,
            "AD9361",
            "Device",
            "USES",
            "Rejected receiver",
            "Device",
            review_status="rejected",
        )
        conflict = KbConflict(
            metric_key="正交频分复用::ACHIEVES::信噪比",
            subject_name="OFDM",
            predicate="ACHIEVES",
            triple_a_id=first.id,
            triple_b_id=second.id,
            value_a="62",
            value_b="48",
            severity="high",
        )
        session.add(conflict)
        await session.flush()
        yield_data = SimpleNamespace(
            chunks=[str(chunk.id) for chunk in chunks],
            uses=str(uses.id),
            snr=str(first.id),
            conflict=str(conflict.id),
        )
    try:
        yield yield_data
    finally:
        async with sessions.begin() as session:
            doc_ids = [doc.id for doc in docs]
            edge_ids = list(
                await session.scalars(
                    select(KbTriple.age_edge_id).where(
                        KbTriple.document_id.in_(doc_ids)
                    )
                )
            )
            await session.execute(delete(KbDocument).where(KbDocument.id.in_(doc_ids)))
            await remove_unused_edges(session, [edge for edge in edge_ids if edge])


def assert_ok(response):
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("error", [OpenAIError("upstream failure"), None])
async def test_hybrid_retrieval_survives_vector_failure(
    service, literature, monkeypatch, error
):
    app, client, roles = service
    monkeypatch.setattr(
        app.state.model_hub,
        "aembed_query",
        AsyncMock(return_value=[1.0], side_effect=error),
    )
    body = assert_ok(
        await client.post(
            f"{INTERNAL}/retrieve",
            headers=roles["kb_viewer"],
            json={"query": "AD9361 OFDM SNR", "use_rerank": False},
        )
    )
    assert body["channel_status"] == {"keyword": "ok", "vector": "error", "graph": "ok"}
    first = next(
        item for item in body["items"] if item["chunk_id"] == literature.chunks[0]
    )
    assert first["channels"] == ["keyword", "graph"]
    assert first["scores"]["vector"] is None
    assert body["graph_edges"]


async def test_vector_retrieval_filters_by_resolved_model(
    service, literature, monkeypatch
):
    app, client, roles = service
    hub = app.state.model_hub
    resolve = AsyncMock(return_value=(hub, SimpleNamespace(model_name="current-model")))
    monkeypatch.setattr(hub, "resolve_embeddings", resolve, raising=False)
    body = assert_ok(
        await client.post(
            f"{INTERNAL}/retrieve",
            headers=roles["kb_viewer"],
            json={"query": "OFDM", "channels": ["vector"], "use_rerank": False},
        )
    )
    resolve.assert_awaited_once_with("embedding")
    assert body["channel_status"]["vector"] == "ok"
    assert [item["chunk_id"] for item in body["items"]] == literature.chunks[:1]


async def test_hybrid_retrieval_qa_and_graph(service, literature):
    app, client, roles = service
    viewer = roles["kb_viewer"]
    query = {"query": "AD9361 OFDM SNR", "top_k": 2}
    body = assert_ok(
        await client.post(f"{INTERNAL}/retrieve", headers=viewer, json=query)
    )
    assert body["channel_status"] == {"keyword": "ok", "vector": "ok", "graph": "ok"}
    assert set(body["channel_latencies_ms"]) == {"keyword", "vector", "graph"}
    assert all(value > 0 for value in body["channel_latencies_ms"].values())
    assert body["reranked"] is True
    assert {"AD9361", "正交频分复用", "信噪比"} == set(body["matched_terms"])
    first, second = body["items"]
    assert [first["chunk_id"], second["chunk_id"]] == literature.chunks
    assert first["channels"] == ["keyword", "vector", "graph"]
    assert first["page_no"] == 4 and first["bbox"] == BBOX
    assert first["latex_content"] == FORMULA and first["scores"]["rerank"] == 1
    assert first["scores"]["keyword"] > 0
    assert first["scores"]["vector"] == 1 and first["scores"]["graph"] > 0
    assert body["conflicts"][0]["conflict_id"] == literature.conflict
    assert body["conflicts"][0]["side_b"]["condition"] == "fading"
    assert len(body["conflicts"]) == 1

    approved = assert_ok(
        await client.post(
            f"{INTERNAL}/retrieve",
            headers=viewer,
            json={
                **query,
                "approved_only": True,
                "doc_types": ["paper"],
                "content_types": ["formula"],
            },
        )
    )
    assert [item["chunk_id"] for item in approved["items"]] == literature.chunks[:1]
    assert not approved["conflicts"]
    assert all(edge["review_status"] == "approved" for edge in approved["graph_edges"])

    formula = assert_ok(
        await client.post(
            f"{INTERNAL}/retrieve",
            headers=viewer,
            json={"query": FORMULA, "channels": ["keyword"], "use_rerank": False},
        )
    )
    assert formula["items"][0]["chunk_id"] == literature.chunks[0]
    assert formula["channel_status"] == {
        "keyword": "ok",
        "vector": "disabled",
        "graph": "disabled",
    }

    qa = assert_ok(await client.post(f"{INTERNAL}/qa", headers=viewer, json=query))
    assert qa["synthesized_by"] == "llm"
    assert app.state.model_hub.chat_slots == ["kb_chat", "kg_extract"]
    assert "[1]" in qa["answer"] and "[999]" not in qa["answer"]
    assert "62 dB" in qa["answer"] and "48 dB" in qa["answer"]
    assert len(qa["citations"]) == 1
    assert qa["citations"][0]["chunk_id"] == literature.chunks[0]
    assert qa["citations"][0]["bbox"] == BBOX and qa["citations"][0]["page_no"] == 4

    graph = f"{INTERNAL}/graph/subgraph"
    overview = assert_ok(await client.get(graph, headers=viewer, params={"limit": 1}))
    assert overview["total_triples"] == 4 and len(overview["edges"]) == 1
    one_hop = assert_ok(
        await client.get(
            graph, headers=viewer, params={"entity_name": "AD9361", "max_hops": 1}
        )
    )
    assert {edge["id"] for edge in one_hop["edges"]} == {literature.uses}
    two_hops = assert_ok(
        await client.get(
            graph, headers=viewer, params={"entity_name": "AD9361", "max_hops": 2}
        )
    )
    assert {edge["predicate"] for edge in two_hops["edges"]} == {
        "USES",
        "ACHIEVES",
        "MEASURES",
    }
    snr = next(node for node in two_hops["nodes"] if node["name"] == "信噪比")
    assert (
        snr["id"] == "Metric:信噪比"
        and snr["degree"] == 2
        and snr["open_conflict_count"] == 1
    )
    filtered = assert_ok(
        await client.get(
            graph,
            headers=viewer,
            params={
                "entity_name": "AD9361",
                "predicates": "ACHIEVES",
                "entity_types": "Metric",
                "q": "信噪比",
            },
        )
    )
    assert filtered["total_triples"] == len(filtered["edges"]) == 2

    provenance = f"{INTERNAL}/graph/provenance"
    origin = assert_ok(
        await client.get(
            provenance, headers=viewer, params={"triple_id": literature.snr}
        )
    )
    assert [triple["id"] for triple in origin["triples"]] == [literature.snr]
    chunk = next(
        chunk for chunk in origin["chunks"] if chunk["chunk_id"] == literature.chunks[0]
    )
    assert (
        chunk["page_no"] == 4
        and chunk["bbox"] == BBOX
        and chunk["latex_content"] == FORMULA
    )
    original = await client.get(chunk["download_url"])
    figure = await client.get(chunk["figure_url"])
    assert original.status_code == 200 and original.content == PDF
    assert figure.status_code == 200 and figure.content == FIGURE
    assert origin["conflicts"][0]["conflict_id"] == literature.conflict
    entity = assert_ok(
        await client.get(provenance, headers=viewer, params={"entity_name": "SNR"})
    )
    assert len(entity["triples"]) == 2
    assert (await client.post(f"{INTERNAL}/retrieve", json=query)).status_code == 401


@pytest.fixture
async def library_documents(service):
    app, _, _ = service
    suffix = uuid4().hex
    async with app.state.db.session_factory.begin() as session:
        docs = [
            KbDocument(
                title=f"Receiver {suffix} {status}",
                venue=f"Journal {suffix}",
                doc_type="paper" if status != "rejected" else "standard",
                sha256=uuid4().hex,
                file_name="receiver.pdf",
                oss_key=f"papers/{suffix}/{status}.pdf",
                review_status=status,
                parse_status="parsed",
                page_count=4,
            )
            for status in ("approved", "pending", "rejected")
        ]
        session.add_all(docs)
        await session.flush()
        for doc in docs:
            session.add_all(
                [
                    KbDocumentChunk(
                        document_id=doc.id,
                        chunk_index=1,
                        content_type="formula",
                        page_no=4,
                        content="Receiver SNR",
                        latex_content=FORMULA,
                    ),
                    KbDocumentChunk(
                        document_id=doc.id,
                        chunk_index=0,
                        content_type="text",
                        page_no=1,
                        content="Abstract",
                    ),
                ]
            )

    try:
        yield docs, suffix
    finally:
        async with app.state.db.session_factory.begin() as session:
            await session.execute(
                delete(KbDocument).where(KbDocument.id.in_([doc.id for doc in docs]))
            )


async def test_open_library_requires_a_read_key_and_filters_unreviewed_documents(
    service, library_documents
):
    _, client, roles = service
    docs, suffix = library_documents
    issued = await client.post(
        "/api/v1/admin/service-keys",
        headers=roles["kb_admin"],
        json={"name": suffix, "scopes": ["kb:retrieve"]},
    )
    assert issued.status_code == 201, issued.text
    key = {"X-KB-API-Key": issued.json()["api_key"]}
    directory = f"{OPEN}/documents"
    detail = f"{directory}/{docs[0].id}"
    chunks = f"{detail}/chunks"
    for path in (directory, detail, chunks):
        for auth in ({}, {"X-KB-API-Key": "kb_live_unknown"}):
            response = await client.get(path, headers=auth)
            assert response.status_code == 401
            assert response.json()["code"] == "INVALID_API_KEY"

    result = assert_ok(
        await client.get(directory, headers=key, params={"q": f" {suffix} "})
    )
    assert result["total"] == 1
    assert [(item["id"], item["review_status"]) for item in result["items"]] == [
        (str(docs[0].id), "approved")
    ]
    assert assert_ok(
        await client.get(
            directory, headers=key, params={"q": suffix, "doc_type": "standard"}
        )
    ) == {"items": [], "total": 0}
    assert assert_ok(await client.get(detail, headers=key))["chunk_count"] == 2
    first_page = assert_ok(
        await client.get(chunks, headers=key, params={"page_size": 1})
    )
    assert first_page["total"] == 2 and first_page["items"][0]["chunk_index"] == 0
    formula = assert_ok(
        await client.get(
            chunks, headers=key, params={"content_type": "formula", "page_no": 4}
        )
    )
    assert formula["total"] == 1 and formula["items"][0]["latex_content"] == FORMULA
    for doc_id in (docs[1].id, docs[2].id, uuid4()):
        for path in (f"{directory}/{doc_id}", f"{directory}/{doc_id}/chunks"):
            response = await client.get(path, headers=key)
            assert response.status_code == 404
            assert response.json()["code"] == "KB_DOCUMENT_NOT_FOUND"


async def test_open_routes_scopes_audit_rate_limit_and_claim_verdicts(
    service, literature
):
    app, client, roles = service

    async def issue(scopes, rpm):
        response = await client.post(
            "/api/v1/admin/service-keys",
            headers=roles["kb_admin"],
            json={"name": uuid4().hex, "scopes": scopes, "rate_limit_rpm": rpm},
        )
        assert response.status_code == 201, response.text
        return response.json()

    limited = await issue(["kb:retrieve"], 1)
    full = await issue(["kb:retrieve", "kb:qa", "kb:verify"], 10)
    trace_id = uuid4().hex
    traced = {
        "X-KB-API-Key": full["api_key"],
        "X-Caller-Trace": "  collab-review-1  ",
        "traceparent": f"00-{trace_id}-0123456789abcdef-01",
    }
    scoped = {"X-KB-API-Key": limited["api_key"]}
    retrieve = {"query": "AD9361 OFDM SNR"}
    claims = {
        "claims": [
            {
                "claim_id": "match",
                "text": "OFDM BER is 2%.",
                "subject_name": "OFDM",
                "object_name": "BER",
                "claimed_value": "2",
                "claimed_unit": "%",
            },
            {
                "claim_id": "mismatch",
                "text": "OFDM BER is 10%.",
                "subject_name": "OFDM",
                "object_name": "BER",
                "claimed_value": "10",
                "claimed_unit": "%",
            },
            {
                "claim_id": "disagreement",
                "text": "The OFDM receiver achieves an SNR of 62 dB.",
            },
            {"claim_id": "missing", "text": "A neutrino beam induces thermal lensing."},
        ]
    }
    try:
        denied = await client.post(f"{OPEN}/verify-claims", headers=scoped, json=claims)
        assert (
            denied.status_code == 403 and denied.json()["code"] == "INSUFFICIENT_SCOPE"
        )
        denied_qa = await client.post(f"{OPEN}/qa", headers=scoped, json=retrieve)
        assert (
            denied_qa.status_code == 403
            and denied_qa.json()["code"] == "INSUFFICIENT_SCOPE"
        )
        for endpoint, payload in (
            ("retrieve", retrieve),
            ("qa", retrieve),
            ("verify-claims", claims),
        ):
            unauthorized = await client.post(f"{OPEN}/{endpoint}", json=payload)
            assert (
                unauthorized.status_code == 401
                and unauthorized.json()["code"] == "INVALID_API_KEY"
            )
        assert_ok(await client.post(f"{OPEN}/retrieve", headers=scoped, json=retrieve))
        rate = await client.post(f"{OPEN}/retrieve", headers=scoped, json=retrieve)
        assert rate.status_code == 429 and rate.json()["code"] == "RATE_LIMIT_EXCEEDED"
        assert (
            rate.headers["X-RateLimit-Remaining"] == "0"
            and int(rate.headers["Retry-After"]) > 0
        )

        assert assert_ok(
            await client.post(f"{OPEN}/retrieve", headers=traced, json=retrieve)
        )["items"]
        assert assert_ok(
            await client.post(f"{OPEN}/qa", headers=traced, json=retrieve)
        )["citations"]
        result = assert_ok(
            await client.post(f"{OPEN}/verify-claims", headers=traced, json=claims)
        )
        assert [item["verdict"] for item in result["results"]] == [
            "supported",
            "contradicted",
            "conflicting_sources",
            "insufficient_evidence",
        ]
        supported, contradicted, disagreement, missing = result["results"]
        assert supported["supporting_citations"][0]["bbox"] == BBOX
        assert contradicted["contradicting_citations"][0]["page_no"] == 4
        assert (
            disagreement["supporting_citations"][0]["chunk_id"] == literature.chunks[0]
        )
        assert (
            disagreement["contradicting_citations"][0]["chunk_id"]
            == literature.chunks[1]
        )
        assert disagreement["conflicts"][0]["conflict_id"] == literature.conflict
        assert (
            not missing["supporting_citations"]
            and not missing["contradicting_citations"]
        )

        async with app.state.db.session_factory() as session:
            logs = list(
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.resource_id == full["key"]["id"],
                        AuditLog.actor_type == "service_key",
                    )
                )
            )
        assert {log.action for log in logs} == {
            "open_api.kb.retrieve",
            "open_api.kb.qa",
            "open_api.kb.verify_claims",
        }
        assert len(logs) == 3
        assert all(
            log.trace_id == trace_id and log.actor_user_id is None for log in logs
        )
        assert all(log.details["caller_trace"] == "collab-review-1" for log in logs)
    finally:
        for receipt in (full, limited):
            await app.state.redis.delete(
                f"kb:ratelimit:service_key:{receipt['key']['id']}"
            )


async def test_unconfigured_models_and_live_metric_comparison(service, literature):
    app, client, roles = service
    viewer = roles["kb_viewer"]

    class UnconfiguredHub(OfflineHub):
        async def get_embeddings(self, slot_key):
            raise HTTPException(409)

        async def rerank(self, query, docs, *, top_n, slot_key):
            raise HTTPException(404)

        async def get_chat_model(self, slot_key):
            raise HTTPException(404)

    app.state.model_hub = UnconfiguredHub()
    async with app.state.db.session_factory.begin() as session:
        await session.execute(delete(KbConflict))

    query = {"query": "AD9361 SNR", "top_k": 1}
    body = assert_ok(
        await client.post(f"{INTERNAL}/retrieve", json=query, headers=viewer)
    )
    assert body["channel_status"] == {
        "keyword": "ok",
        "vector": "unconfigured",
        "graph": "ok",
    }
    assert body["reranked"] is False and body["items"][0]["scores"]["rerank"] is None
    (comparison,) = body["conflicts"]
    assert comparison["conflict_id"] is None and comparison["severity"] == "high"
    assert {comparison["side_a"]["value"], comparison["side_b"]["value"]} == {
        "62",
        "48",
    }

    fallback = assert_ok(
        await client.post(f"{INTERNAL}/qa", json=query, headers=viewer)
    )
    assert fallback["synthesized_by"] == "extractive_fallback"
    assert fallback["citations"][0]["bbox"] == BBOX
    assert "[1]" in fallback["answer"] and "48 dB" in fallback["answer"]

    clean = assert_ok(
        await client.post(
            f"{INTERNAL}/qa", json={**query, "include_conflicts": False}, headers=viewer
        )
    )
    assert not clean["conflicts"] and "Source disagreements:" not in clean["answer"]

    missing = assert_ok(
        await client.post(
            f"{INTERNAL}/verify-claims",
            json={
                "claims": [
                    {"claim_id": "missing", "text": "Zqxv thermal neutrino lensing"}
                ]
            },
            headers=viewer,
        )
    )
    assert missing["results"][0]["verdict"] == "insufficient_evidence"
