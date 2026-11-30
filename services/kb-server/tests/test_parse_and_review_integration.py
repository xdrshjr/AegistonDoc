import base64
from asyncio import wait_for
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import httpx2
import pytest
from fastapi import HTTPException
from kb_server.graph_store import query_neighbors
from kb_server.models import (
    KB_EMBEDDING_DIM,
    KbConflict,
    KbDocument,
    KbDocumentChunk,
    KbKnowledgeVersion,
    KbTriple,
)
from kb_workers.extractor import TripleExtractionResult
from kb_workers.parse_pipeline import execute_parse_document
from kb_workers.parser import (
    ChartSummaryDTO,
    MinerUAdapter,
    ParsedChunk,
    ParsedDocument,
)
from openai import BadRequestError, OpenAIError
from shared_py.db.models import AuditLog, SystemErrorLog
from shared_py.model_transport import ERROR_SUMMARY_EXTENSION
from sqlalchemy import func, select

BASE = "/api/v1/kb"
PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8ZkAAAAASUVORK5CYII="
FIGURE = base64.b64decode(PNG_BASE64)
BANDWIDTH_TRIPLE = {
    "subject_name": "ad9361",
    "subject_type": "Device",
    "predicate": "MEASURES",
    "object_name": "NF",
    "object_type": "Metric",
    "metric_value": "3 dB",
}


class OfflineHub:
    def __init__(self, dimensions=1024, *, model="text-embedding-v4"):
        self.dimensions = dimensions
        self.model = model
        self.schema = None
        self.vision_calls = 0
        self.embedding_calls = 0
        self.chat_slots = []

    async def get_chat_model(self, slot):
        assert slot in {"vision_vl", "kg_extract"}
        self.chat_slots.append(slot)
        return self

    def with_structured_output(self, schema):
        self.schema = schema
        return self

    async def ainvoke(self, messages):
        if self.schema is ChartSummaryDTO:
            data = messages[0]["content"][1]["image_url"]["url"]
            assert data == f"data:image/png;base64,{PNG_BASE64}"
            self.vision_calls += 1
            return ChartSummaryDTO(
                title="AD9361 receive chain",
                chart_type="block diagram",
                summary="The AD9361 receiver contains an ADC.",
                extracted_metrics=[],
                devices_mentioned=["AD9361"],
            )
        assert self.schema is TripleExtractionResult
        value = next(
            (v for v in ["62 dB", "48 dB"] if v in messages[-1]["content"]), None
        )
        return TripleExtractionResult.model_validate(
            {
                "triples": [
                    {
                        "subject_name": "AD9361",
                        "subject_type": "Device",
                        "predicate": "ACHIEVES",
                        "object_name": "SNR",
                        "object_type": "Metric",
                        "metric_value": value,
                        "confidence": 0.97,
                    }
                ]
                if value
                else []
            }
        )

    async def resolve_embeddings(self, slot):
        assert slot == "embedding"
        self.embedding_calls += 1
        return self, SimpleNamespace(model_name=self.model)

    async def aembed_documents(self, texts):
        return [
            [0.0, 1.0] + [0.0] * (self.dimensions - 2)
            if text.startswith("$$")
            else [1.0, 0.0] + [0.0] * (self.dimensions - 2)
            for text in texts
        ]


def parsed_paper():
    return MinerUAdapter().parse_content_list(
        [
            {
                "type": "text",
                "text": "Receiver sensitivity study",
                "page_idx": 0,
                "bbox": [25, 10, 975, 48],
            },
            {
                "type": "text",
                "text": "Right column discussion",
                "page_idx": 0,
                "bbox": [510, 60, 975, 130],
            },
            {
                "type": "text",
                "text": "The AD9361 achieved SNR of 62 dB.",
                "page_idx": 0,
                "bbox": [25, 90, 490, 140],
            },
            {
                "type": "equation",
                "text": r"$$SNR=10\log_{10}(P_s/P_n)$$",
                "page_idx": 0,
                "bbox": [25, 155, 490, 185],
            },
            {
                "type": "image",
                "img_path": f"data:image/png;base64,{PNG_BASE64}",
                "page_idx": 0,
                "bbox": [520, 180, 955, 440],
                "img_caption": ["Receiver block diagram"],
            },
            {
                "type": "table",
                "table_body": "| Parameter | Typical |\n| --- | --- |\n| NF | 3 dB |",
                "page_idx": 1,
                "bbox": [25, 550, 975, 990],
            },
            {
                "type": "table",
                "table_body": "| Parameter | Typical |\n| --- | --- |\n| Gain | 20 dB |",
                "page_idx": 2,
                "bbox": [25, 10, 975, 115],
            },
        ]
    )


async def test_parse_and_review(service):
    app, client, roles = service
    editor = roles["kb_editor"]
    viewer = roles["kb_viewer"]
    sessions = app.state.db.session_factory

    async def request(method, path, headers=editor, **kwargs):
        return await client.request(method, BASE + path, headers=headers, **kwargs)

    async def upload(name, data, doc_type):
        response = await request(
            "POST",
            "/documents/upload",
            files={"files": (name, data)},
            data={"doc_type": doc_type},
        )
        assert response.status_code == 201, response.text
        return UUID(response.json()["documents"][0]["id"])

    first = await upload(
        "receiver.md",
        b"# Study\nThe AD9361 has a measured SNR of 62 dB in the prototype.",
        "paper",
    )
    second = await upload(
        "ad9361.txt",
        b"# AD9361 Datasheet\nThe measured SNR is 48 dB at room temperature.",
        "datasheet",
    )
    document = f"/documents/{first}"
    hub = OfflineHub()

    async def parse(doc_id, parsed=None, model=hub):
        return await execute_parse_document(
            doc_id,
            settings=app.state.settings,
            storage=app.state.storage,
            model_hub=model,
            parsed=parsed,
        )

    async def enqueue(document_id):
        async with sessions() as session:
            assert (
                await session.get_one(KbDocument, document_id)
            ).parse_status == "pending"
        return "offline-task"

    app.state.task_dispatcher.enqueue_parse = enqueue
    task = await request("POST", document + "/parse")
    assert task.status_code == 202 and task.json()["celery_task_id"] == "offline-task"
    assert (await parse(first, parsed_paper()))["status"] == "parsed"
    assert (await parse(second))["status"] == "parsed"
    assert hub.vision_calls == 1
    assert hub.embedding_calls == 2

    async with sessions() as session:
        rows = (
            await session.scalars(
                select(KbTriple).where(KbTriple.document_id.in_([first, second]))
            )
        ).all()
        assert len(rows) == 2
        assert {row.metric_value for row in rows} == {"62 dB", "48 dB"}
        assert all(
            row.object_name == "信噪比"
            and row.age_edge_id
            and row.review_status == "pending"
            for row in rows
        )
        paper_triple = next(row for row in rows if row.document_id == first)
        assert paper_triple.bbox == [25, 90, 490, 140] and paper_triple.page_no == 1
        paths = await query_neighbors(session, ["AD9361"], max_hops=1)
        assert any(
            [node["label"] for node in path] == ["Device", "ACHIEVES", "Metric"]
            and path[-1]["properties"]["name"] == "信噪比"
            for path in paths
        )
        target = [0.0, 1.0] + [0.0] * 1022
        nearest = await session.scalar(
            select(KbDocumentChunk)
            .where(KbDocumentChunk.document_id == first)
            .order_by(KbDocumentChunk.embedding.cosine_distance(target))
            .limit(1)
        )
        assert nearest is not None
        assert len(nearest.embedding) == 1024 and nearest.content_type == "formula"
        conflict = (await session.scalars(select(KbConflict))).one()
        assert conflict.metric_key == "AD9361::ACHIEVES::信噪比"
        assert conflict.resolution_status == "open" and conflict.severity == "high"

    chunk_path = document + "/chunks"
    response = await request("GET", chunk_path, viewer)
    assert response.status_code == 200, response.text
    chunks = response.json()["items"]
    assert [chunk["content_type"] for chunk in chunks] == [
        "text",
        "text",
        "formula",
        "text",
        "figure",
        "table",
    ]
    assert all(
        chunk["has_embedding"]
        and chunk["embedding_model"] == "text-embedding-v4"
        and "embedding" not in chunk
        for chunk in chunks
    )
    formula, figure, table = [
        next(c for c in chunks if c["content_type"] == kind)
        for kind in ("formula", "figure", "table")
    ]
    assert formula["latex_content"] == r"$$SNR=10\log_{10}(P_s/P_n)$$"
    assert table["structured_data"]["continued_pages"] == [2, 3]
    assert table["structured_data"]["page_bboxes"]["3"] == [25, 10, 975, 115]
    assert figure["structured_data"]["vl_summary"]["chart_type"] == "block diagram"
    assert await app.state.storage.get_bytes(figure["figure_oss_key"]) == FIGURE
    figure_path = f"/chunks/{figure['id']}/figure-url"
    url = (await request("GET", figure_path, viewer)).json()["url"]
    download = await client.get(url)
    assert download.status_code == 200 and download.content == FIGURE
    assert (
        await request("GET", f"/chunks/{formula['id']}/figure-url", viewer)
    ).status_code == 404
    assert (
        await request("GET", f"/chunks/{uuid4()}/figure-url", viewer)
    ).status_code == 404

    for headers in roles.values():
        detail = (await request("GET", document, headers)).json()
        assert detail["parse_status"] == "parsed" and detail["page_count"] == 3
        assert [
            detail[k] for k in ("chunk_count", "triple_count", "open_conflict_count")
        ] == [6, 1, 1]
        for path, params in [
            (chunk_path, {"content_type": "formula", "page_no": 1}),
            (
                "/triples",
                {
                    "document_id": str(first),
                    "review_status": "pending",
                    "predicate": "ACHIEVES",
                    "q": "信噪比",
                },
            ),
            ("/glossary", {"category": "metric", "q": "SNR"}),
            (
                "/conflicts",
                {"resolution_status": "open", "metric_key": "AD9361::ACHIEVES::信噪比"},
            ),
            ("/versions", {"entity_type": "document", "entity_id": str(first)}),
        ]:
            listing = await request("GET", path, headers, params=params)
            assert listing.status_code == 200 and listing.json()["total"] == 1, (
                listing.text
            )
        assert (await request("GET", figure_path, headers)).status_code == 200

    formula_path = f"/chunks/{formula['id']}"
    triple_path = f"/triples/{paper_triple.id}"
    resolve_path = f"/conflicts/{conflict.id}/resolve"
    glossary_body = {
        "canonical_name": "测试中频",
        "aliases": ["Test IF"],
        "category": "metric",
    }
    edits = [
        (
            "PATCH",
            document + "/review",
            {"review_status": "approved", "change_reason": "Verified source"},
        ),
        (
            "PATCH",
            formula_path,
            {"latex_content": "SNR=10x", "change_reason": "Fixed formula"},
        ),
        ("PATCH", triple_path, {"review_status": "approved", "object_name": "SNR"}),
        (
            "POST",
            resolve_path,
            {
                "resolution_status": "resolved",
                "resolution_note": "Different test conditions",
            },
        ),
        (
            "POST",
            "/triples",
            {**BANDWIDTH_TRIPLE, "document_id": str(first), "chunk_id": formula["id"]},
        ),
        ("POST", "/glossary", glossary_body),
    ]
    for method, path, body in [
        *edits,
        ("POST", document + "/parse", None),
        ("PATCH", f"/glossary/{uuid4()}", {"description": "blocked"}),
        ("DELETE", f"/glossary/{uuid4()}", None),
    ]:
        denied = await request(method, path, viewer, json=body)
        assert denied.status_code == 403 and denied.json()["code"] == "FORBIDDEN", (
            denied.text
        )

    for (method, path, body), status in zip(
        edits, [200, 200, 200, 200, 201, 201], strict=True
    ):
        changed = await request(method, path, json=body)
        assert changed.status_code == status, changed.text
        if path == "/glossary":
            term_path = f"/glossary/{changed.json()['id']}"
        if path == "/triples":
            created_triple = changed.json()
            assert (
                created_triple["object_name"] == "噪声系数"
                and created_triple["age_edge_id"]
            )
    assert (await request("POST", "/glossary", json=glossary_body)).json()[
        "code"
    ] == "KB_GLOSSARY_TERM_EXISTS"
    assert (
        await request("PATCH", term_path, json={"canonical_name": "信噪比"})
    ).json()["code"] == "KB_GLOSSARY_TERM_EXISTS"
    change_term = await request("PATCH", term_path, json={"description": "Reviewed"})
    assert change_term.json()["description"] == "Reviewed"
    assert (await request("DELETE", term_path)).status_code == 204
    assert (await request("DELETE", term_path)).status_code == 404

    async with sessions() as session:
        row = await session.get_one(KbTriple, paper_triple.id)
        assert (
            row.review_status == "approved"
            and row.object_name == "信噪比"
            and row.version == 2
        )
        resolved = await session.get_one(KbConflict, conflict.id)
        assert (
            resolved.resolved_by_id
            and resolved.resolved_at
            and resolved.resolution_status == "resolved"
        )
        assert await session.scalar(select(func.count()).select_from(KbConflict)) == 1
        revisions = (
            await session.scalars(
                select(KbKnowledgeVersion).where(
                    KbKnowledgeVersion.entity_id == UUID(formula["id"])
                )
            )
        ).all()
        assert (
            len(revisions) == 1 and revisions[0].snapshot["latex_content"] == "SNR=10x"
        )
        audit = (
            await session.scalars(select(AuditLog).where(AuditLog.action.like("kb.%")))
        ).all()
        expected = {
            "kb.document.parse",
            "kb.document.review",
            "kb.chunk.update",
            "kb.triple.review",
            "kb.conflict.resolve",
            "kb.triple.create",
            "kb.glossary.create",
            "kb.glossary.update",
            "kb.glossary.delete",
        }
        assert expected <= {entry.action for entry in audit if entry.actor_user_id}

    with pytest.raises(ValueError, match="Embedding dimension mismatch"):
        await parse(first, parsed_paper(), OfflineHub(768))

    async with sessions() as session:
        row = await session.get_one(KbDocument, first)
        assert (
            row.parse_status == "failed"
            and row.provenance["parse_error"] == "ValueError"
            and row.provenance["parse_error_message"]
            == "Embedding dimension mismatch: expected 1024, got 768"
        )
        error_log = (
            await session.scalars(
                select(SystemErrorLog).where(
                    SystemErrorLog.service == "kb-workers",
                    SystemErrorLog.context["document_id"].astext == str(first),
                )
            )
        ).one()
        assert error_log.logger_name == "kb_workers.parse_pipeline"
        assert error_log.message == "Document parse failed"
        assert error_log.context["error_type"] == "ValueError"
        assert error_log.stack_trace and "ValueError: Embedding dimension mismatch" in (
            error_log.stack_trace
        )
        assert (
            await session.get_one(KbDocumentChunk, UUID(formula["id"]))
        ).latex_content == "SNR=10x"
        assert await session.get(KbConflict, conflict.id) is not None

    message = (
        "Embedding model mismatch with existing indexed chunks; rebuild vectors first"
    )
    with pytest.raises(ValueError, match=message):
        await parse(first, parsed_paper(), OfflineHub(model="other-embedding-model"))
    async with sessions() as session:
        row = await session.get_one(KbDocument, first)
        assert row.parse_status == "failed"
        assert row.provenance["parse_error_message"] == message
        assert (
            await session.get_one(KbDocumentChunk, UUID(formula["id"]))
        ).latex_content == "SNR=10x"
        assert set(
            await session.scalars(
                select(KbDocumentChunk.embedding_model).where(
                    KbDocumentChunk.document_id == second
                )
            )
        ) == {"text-embedding-v4"}

    assert (await parse(first, parsed_paper()))["status"] == "parsed"
    async with sessions() as session:
        row = await session.get_one(KbDocument, first)
        assert "parse_error" not in row.provenance
        assert "parse_error_message" not in row.provenance
        versions = (
            await session.scalars(
                select(KbKnowledgeVersion)
                .where(KbKnowledgeVersion.entity_id == first)
                .order_by(KbKnowledgeVersion.version_no)
            )
        ).all()
        assert len(versions) == 4
        assert len({version.version_no for version in versions}) == 4
        assert any(
            chunk["latex_content"] == "SNR=10x"
            for chunk in versions[-2].snapshot["chunks"]
        )
        assert await session.get(KbTriple, UUID(created_triple["id"])) is None
        assert await session.scalar(select(func.count()).select_from(KbConflict)) == 1
        paths = await query_neighbors(session, ["AD9361"], max_hops=1)
        assert all(path[1]["label"] != "MEASURES" for path in paths)


@pytest.mark.parametrize(
    "status, detail",
    [(404, "Model slot is not configured"), (409, "Model slot is disabled")],
)
async def test_embedding_preflight_fails_before_chat_calls(
    service, monkeypatch, status, detail
):
    app, _, _ = service
    sessions = app.state.db.session_factory
    async with sessions.begin() as session:
        doc = KbDocument(
            title="Preflight test",
            doc_type="paper",
            sha256=sha256(uuid4().bytes).hexdigest(),
        )
        session.add(doc)
        await session.flush()
    hub = OfflineHub()
    resolve = AsyncMock(side_effect=HTTPException(status, detail))
    monkeypatch.setattr(hub, "resolve_embeddings", resolve)
    with pytest.raises(HTTPException) as exc:
        await execute_parse_document(
            doc.id,
            settings=app.state.settings,
            storage=app.state.storage,
            model_hub=hub,
            parsed=parsed_paper(),
        )
    assert exc.value.status_code == status
    resolve.assert_awaited_once_with("embedding")
    assert not hub.chat_slots
    async with sessions() as session:
        row = await session.get_one(KbDocument, doc.id)
        assert row.parse_status == "failed"
        assert row.provenance["parse_error"] == "HTTPException"
        assert row.provenance["parse_error_message"] == f"HTTP {status} · {detail}"


async def test_parse_redacts_provider_error_and_persists_empty_chunk(
    service, monkeypatch
):
    app, _, _ = service
    sessions = app.state.db.session_factory
    async with sessions.begin() as session:
        doc = KbDocument(
            title="Embedding response test",
            doc_type="paper",
            sha256=sha256(uuid4().bytes).hexdigest(),
        )
        session.add(doc)
        await session.flush()
    parsed = ParsedDocument(
        page_count=1,
        parser_engine="offline",
        chunks=[
            ParsedChunk(content_type="figure", content=" \n"),
            ParsedChunk(content_type="text", content="A receiver"),
        ],
    )
    hub = OfflineHub()
    upstream = httpx2.Response(
        400,
        request=httpx2.Request("POST", "https://provider.invalid/embeddings"),
        extensions={
            ERROR_SUMMARY_EXTENSION: (
                "batch size is invalid; api_key=provider-secret " + "x" * 500
            )
        },
    )
    with monkeypatch.context() as patch:
        patch.setattr(
            hub,
            "aembed_documents",
            AsyncMock(
                side_effect=BadRequestError(
                    "Invalid request", response=upstream, body=None
                )
            ),
        )
        with pytest.raises(BadRequestError):
            await execute_parse_document(
                doc.id,
                settings=app.state.settings,
                storage=app.state.storage,
                model_hub=hub,
                parsed=parsed,
            )
    async with sessions() as session:
        row = await session.get_one(KbDocument, doc.id)
        assert row.parse_status == "failed"
        assert row.provenance["parse_error"] == "BadRequestError"
        summary = row.provenance["parse_error_message"]
        assert summary.startswith("HTTP 400 · batch size is invalid; [redacted]")
        assert len(summary) <= 500 and "provider-secret" not in summary

    await execute_parse_document(
        doc.id,
        settings=app.state.settings,
        storage=app.state.storage,
        model_hub=hub,
        parsed=parsed,
    )
    async with sessions() as session:
        empty, embedded = await session.scalars(
            select(KbDocumentChunk)
            .where(KbDocumentChunk.document_id == doc.id)
            .order_by(KbDocumentChunk.chunk_index)
        )
        assert empty.embedding is None and empty.embedding_model == ""
        assert embedded.embedding is not None and embedded.embedding_model == hub.model


async def test_review_reembeds_single_chunk_and_missing_document_vectors(
    service, monkeypatch
):
    app, client, roles = service
    editor, viewer = roles["kb_editor"], roles["kb_viewer"]
    hub = OfflineHub()
    generate = AsyncMock(wraps=hub.aembed_documents)
    monkeypatch.setattr(hub, "aembed_documents", generate)
    app.state.model_hub = hub
    sessions = app.state.db.session_factory
    original_vector = [0.0, 1.0] + [0.0] * (KB_EMBEDDING_DIM - 2)
    async with sessions.begin() as session:
        doc = KbDocument(
            title="Reembedding test",
            doc_type="paper",
            sha256=uuid4().hex,
            parse_status="parsed",
        )
        session.add(doc)
        await session.flush()
        chunks = [
            KbDocumentChunk(
                document_id=doc.id,
                chunk_index=index,
                content_type="text",
                content=content,
                embedding=original_vector if index < 2 else None,
                embedding_model=hub.model if index < 2 else "",
            )
            for index, content in enumerate(
                [
                    "Original text",
                    "Already embedded",
                    "Missing first",
                    "  ",
                    "Missing second",
                ]
            )
        ]
        session.add_all(chunks)
        await session.flush()
        doc_id = doc.id
        edited, existing, missing_first, empty, missing_second = [
            row.id for row in chunks
        ]

    before = await client.get(f"{BASE}/embedding-space", headers=viewer)
    assert before.status_code == 200, before.text
    chunk_path = f"{BASE}/chunks/{edited}"
    chunk_reembed = f"{chunk_path}/reembed"
    doc_reembed = f"{BASE}/documents/{doc_id}/reembed"
    for url in (chunk_reembed, doc_reembed):
        denied = await client.post(url, headers=viewer)
        assert denied.status_code == 403, denied.text
    response = await client.patch(
        chunk_path, headers=editor, json={"content": "Edited by hand"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["has_embedding"] is False
    assert response.json()["embedding_model"] == ""
    patched_version = response.json()["version"]

    response = await client.post(f"{BASE}/chunks/{empty}/reembed", headers=editor)
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "KB_CHUNK_CONTENT_EMPTY"
    with monkeypatch.context() as patch:
        patch.setattr(
            hub, "resolve_embeddings", AsyncMock(side_effect=HTTPException(404))
        )
        response = await client.post(chunk_reembed, headers=editor)
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "KB_EMBEDDING_UNCONFIGURED"
    with monkeypatch.context() as patch:
        patch.setattr(hub, "model", "different-model")
        response = await client.post(chunk_reembed, headers=editor)
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "KB_EMBEDDING_MODEL_MISMATCH"
    generate.assert_not_awaited()

    response = await client.post(chunk_reembed, headers=editor)
    assert response.status_code == 200, response.text
    assert response.json()["has_embedding"] is True
    assert response.json()["embedding_model"] == hub.model
    assert response.json()["content"] == "Edited by hand"
    assert response.json()["version"] == patched_version + 1
    generate.assert_awaited_once_with(["Edited by hand"])

    for invalid in (
        [original_vector],
        [[1.0], original_vector],
        [
            original_vector,
            [float("nan"), *original_vector[1:]],
        ],
        [original_vector, [0.0] * KB_EMBEDDING_DIM],
    ):
        with monkeypatch.context() as patch:
            patch.setattr(hub, "aembed_documents", AsyncMock(return_value=invalid))
            response = await client.post(doc_reembed, headers=editor)
        assert response.status_code == 502, response.text
        assert response.json()["code"] == "KB_EMBEDDING_FAILED"
    with monkeypatch.context() as patch:
        patch.setattr(
            hub,
            "aembed_documents",
            AsyncMock(side_effect=OpenAIError("Sensitive upstream error")),
        )
        response = await client.post(doc_reembed, headers=editor)
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "KB_EMBEDDING_FAILED"
    assert "Sensitive upstream error" not in response.text
    async with sessions() as session:
        for chunk_id in (missing_first, missing_second):
            assert (await session.get_one(KbDocumentChunk, chunk_id)).embedding is None

    response = await client.post(doc_reembed, headers=editor)
    assert response.status_code == 200, response.text
    assert response.json() == {
        "document_id": str(doc_id),
        "embedded_count": 2,
        "skipped_empty_count": 1,
        "embedding_model": hub.model,
    }
    generate.assert_awaited_with(["Missing first", "Missing second"])
    noop = await client.post(doc_reembed, headers=editor)
    assert noop.status_code == 200, noop.text
    assert noop.json() == {**response.json(), "embedded_count": 0}
    assert generate.await_count == 2

    after = await client.get(f"{BASE}/embedding-space", headers=viewer)
    assert after.status_code == 200, after.text
    assert after.json()["missing_count"] == before.json()["missing_count"] - 2
    assert (
        after.json()["embedding_model_counts"][hub.model]
        == before.json()["embedding_model_counts"][hub.model] + 2
    )
    async with sessions() as session:
        for chunk_id in (edited, missing_first, missing_second):
            row = await session.get_one(KbDocumentChunk, chunk_id)
            assert len(row.embedding) == KB_EMBEDDING_DIM and row.embedding[0] == 1.0
            assert row.embedding_model == hub.model
        assert (
            await session.get_one(KbDocumentChunk, existing)
        ).embedding == original_vector
        assert (await session.get_one(KbDocumentChunk, empty)).embedding is None
        revision = (
            await session.scalars(
                select(KbKnowledgeVersion).where(
                    KbKnowledgeVersion.entity_id == edited,
                    KbKnowledgeVersion.version_no == patched_version + 1,
                )
            )
        ).one()
        assert revision.snapshot["content"] == "Edited by hand"
        assert revision.snapshot["embedding_model"] == hub.model
        actions = set(
            await session.scalars(
                select(AuditLog.action).where(
                    AuditLog.resource_id.in_([str(doc_id), str(edited)])
                )
            )
        )
        assert {"kb.chunk.reembed", "kb.document.reembed"} <= actions

    async def edit_during_embedding(texts):
        assert texts == ["Edited by hand"]
        patch_response = await wait_for(
            client.patch(
                chunk_path, headers=editor, json={"content": "Concurrent edit"}
            ),
            timeout=5,
        )
        assert patch_response.status_code == 200, patch_response.text
        return [original_vector]

    monkeypatch.setattr(hub, "aembed_documents", edit_during_embedding)
    response = await client.post(chunk_reembed, headers=editor)
    assert response.status_code == 409, response.text
    assert response.json()["code"] == "KB_CHUNKS_CHANGED"
    async with sessions() as session:
        row = await session.get_one(KbDocumentChunk, edited)
        assert row.content == "Concurrent edit"
        assert row.embedding is None and row.embedding_model == ""
