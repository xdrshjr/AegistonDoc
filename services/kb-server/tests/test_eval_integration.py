import json
from statistics import fmean
from uuid import UUID, uuid4

import pytest
import test_retrieval_and_open_api_integration as retrieval_tests
from kb_server import evaluation
from kb_server.eval_benchmark import run_benchmark_cli
from kb_server.evaluation import DEFAULT_GOLDEN_DATASET_NAME, percentile
from kb_server.models import KbDocumentChunk, KbEvalDataset, KbEvalRun
from shared_py.db.models import AuditLog
from sqlalchemy import delete, select

literature = retrieval_tests.literature

EVAL = "/api/v1/kb/eval"
QUESTION = "AD9361 OFDM SNR"
METRICS = {
    "recall",
    "precision",
    "faithfulness",
    "citation_traceability",
    "p95_latency_ms",
    "p50_latency_ms",
    "avg_latency_ms",
}


def _expect(response, status: int):
    assert response.status_code == status, response.text
    return response.json() if response.content else None


@pytest.mark.parametrize("writer", ["kb_editor", "kb_admin"])
async def test_eval_roles_crud_and_persisted_report(service, literature, writer):
    app, client, roles = service
    auth = roles[writer]
    viewer = roles["kb_viewer"]
    sessions = app.state.db.session_factory
    async with sessions() as session:
        chunk_docs = {
            str(chunk_id): str(document_id)
            for chunk_id, document_id in await session.execute(
                select(KbDocumentChunk.id, KbDocumentChunk.document_id).where(
                    KbDocumentChunk.id.in_([UUID(ident) for ident in literature.chunks])
                )
            )
        }
    doc_ids = [chunk_docs[ident] for ident in literature.chunks]

    seed_url = f"{EVAL}/datasets/seed-default"
    seed = _expect(await client.post(seed_url, headers=auth), 201)
    assert seed["name"] == DEFAULT_GOLDEN_DATASET_NAME and seed["item_count"] >= 8
    seed_again = _expect(await client.post(seed_url, headers=auth), 201)
    assert seed_again == seed
    seeds = _expect(
        await client.get(f"{EVAL}/datasets/{seed['id']}/items", headers=viewer), 200
    )
    assert seeds["total"] == seed["item_count"]
    assert all(
        item["expected_metrics"]["terms"] and item["tags"] for item in seeds["items"]
    )
    assert {
        "noise",
        "multipath",
        "spectrum",
        "adaptive",
        "direction_finding",
        "radar",
        "dynamic_range",
        "conflicts",
    } <= {tag for item in seeds["items"] for tag in item["tags"]}

    datasets_url = f"{EVAL}/datasets"
    name = f"信号处理验收 {uuid4().hex}"
    dataset = _expect(
        await client.post(datasets_url, headers=auth, json={"name": f" {name} "}), 201
    )
    dataset_id = dataset["id"]
    dataset_url = f"{datasets_url}/{dataset_id}"
    items_url = f"{dataset_url}/items"
    trigger_url = f"{dataset_url}/runs"
    assert dataset["name"] == name and dataset["item_count"] == 0
    assert dataset["latest_run_id"] is None and dataset["latest_run_status"] is None
    assert (
        _expect(
            await client.post(datasets_url, headers=auth, json={"name": name}), 409
        )["code"]
        == "KB_EVAL_DATASET_EXISTS"
    )
    assert (
        _expect(
            await client.patch(dataset_url, headers=auth, json={"name": seed["name"]}),
            409,
        )["code"]
        == "KB_EVAL_DATASET_EXISTS"
    )
    assert (
        _expect(await client.post(trigger_url, headers=auth, json={}), 422)["code"]
        == "KB_EVAL_DATASET_EMPTY"
    )
    _expect(await client.patch(dataset_url, headers=auth, json={"name": None}), 422)
    updated = _expect(
        await client.patch(
            dataset_url, headers=auth, json={"description": "Two receiver studies"}
        ),
        200,
    )
    assert updated["description"] == "Two receiver studies"
    assert updated["name"] == name and updated["updated_at"] >= dataset["updated_at"]

    item_data = {
        "question": QUESTION,
        "ground_truth": "The first paper reports an SNR of 62 dB.",
        "expected_doc_ids": doc_ids[:1],
        "tags": ["receiver", "", " receiver "],
    }
    first = _expect(await client.post(items_url, headers=auth, json=item_data), 201)
    second = _expect(
        await client.post(
            items_url, headers=auth, json={**item_data, "expected_doc_ids": doc_ids}
        ),
        201,
    )
    disposable = _expect(
        await client.post(items_url, headers=auth, json=item_data), 201
    )
    item_url = f"{EVAL}/items/{first['id']}"
    assert first["tags"] == ["receiver"]
    _expect(
        await client.patch(item_url, headers=auth, json={"expected_doc_ids": None}), 422
    )
    item = _expect(
        await client.patch(
            item_url, headers=auth, json={"tags": ["receiver", "conflicts"]}
        ),
        200,
    )
    assert (
        item["tags"] == ["receiver", "conflicts"]
        and item["expected_doc_ids"] == doc_ids[:1]
    )
    _expect(await client.delete(f"{EVAL}/items/{disposable['id']}", headers=auth), 204)
    assert (
        _expect(
            await client.get(items_url, headers=auth, params={"page_size": 1}), 200
        )["total"]
        == 2
    )

    for method, url, payload in (
        ("POST", seed_url, None),
        ("POST", datasets_url, {"name": "forbidden"}),
        ("PATCH", dataset_url, {"description": "forbidden"}),
        ("DELETE", dataset_url, None),
        ("POST", items_url, item_data),
        ("PATCH", item_url, {"tags": []}),
        ("DELETE", item_url, None),
        ("POST", trigger_url, {}),
    ):
        denied = await client.request(method, url, headers=viewer, json=payload)
        assert _expect(denied, 403)["code"] == "FORBIDDEN"

    retrieval = _expect(
        await client.post(
            "/api/v1/kb/retrieve", headers=auth, json={"query": QUESTION, "top_k": 2}
        ),
        200,
    )
    assert retrieval["channel_status"] == dict.fromkeys(
        ("keyword", "vector", "graph"), "ok"
    )
    assert retrieval["items"][0]["channels"] == ["keyword", "vector", "graph"]
    reranks = len(app.state.model_hub.rerank_inputs)
    result = _expect(
        await client.post(
            trigger_url, headers=auth, json={"top_k": 2, "prefer_ragas": False}
        ),
        201,
    )
    assert result["status"] == "succeeded", result["summary"]
    assert len(app.state.model_hub.rerank_inputs) - reranks == 2
    run_id = result["id"]
    assert result["triggered_by_id"] == dataset["created_by_id"]
    assert result["started_at"] <= result["finished_at"]
    assert (
        result["recall"]
        == result["faithfulness"]
        == result["citation_traceability"]
        == 1.0
    )
    assert result["precision"] == 0.75
    details = {row["item_id"]: row for row in result["item_results"]}
    assert set(details) == {first["id"], second["id"]}
    assert details[first["id"]]["matched_expected_doc_ids"] == doc_ids[:1]
    assert (
        details[first["id"]]["precision"] == 0.5
        and details[second["id"]]["precision"] == 1.0
    )
    for row in details.values():
        assert (
            row["retrieved_doc_ids"] == doc_ids
            and "Source disagreements:" in row["answer"]
        )
        assert (
            row["citation_count"]
            == row["traceable_citation_count"]
            == row["conflict_count"]
            == 1
        )
        assert row["synthesized_by"] == "llm" and row["latency_ms"] > 0
    latencies = [row["latency_ms"] for row in details.values()]
    summary = result["summary"]
    assert result["p95_latency_ms"] == pytest.approx(percentile(latencies, 0.95))
    assert summary["p50_latency_ms"] == pytest.approx(percentile(latencies, 0.50))
    assert summary["avg_latency_ms"] == pytest.approx(fmean(latencies))
    assert (
        summary["evaluator"] == "builtin_grounded" and summary["ragas_item_count"] == 0
    )
    assert (
        summary["channels"] == ["keyword", "vector", "graph"] and summary["top_k"] == 2
    )
    assert summary["use_rerank"] is True and summary["approved_only"] is False
    assert summary["item_count"] == summary["conflicts_detected"] == 2
    assert summary["tag_breakdown"]["receiver"]["precision"] == 0.75
    assert summary["tag_breakdown"]["conflicts"]["precision"] == 0.5

    runs_url = f"{EVAL}/runs"
    for role_auth in roles.values():
        listing = _expect(await client.get(datasets_url, headers=role_auth), 200)
        listed = next(row for row in listing["items"] if row["id"] == dataset_id)
        assert listed["item_count"] == 2
        assert (
            listed["latest_run_id"] == run_id
            and listed["latest_run_status"] == "succeeded"
        )
        assert (
            _expect(await client.get(items_url, headers=role_auth), 200)["total"] == 2
        )
        runs = _expect(
            await client.get(
                runs_url,
                headers=role_auth,
                params={"dataset_id": dataset_id, "status": "succeeded"},
            ),
            200,
        )
        assert runs == {"total": 1, "items": [result]}
        assert (
            _expect(await client.get(f"{runs_url}/{run_id}", headers=role_auth), 200)
            == result
        )
        report = _expect(
            await client.get(f"{runs_url}/{run_id}/report", headers=role_auth), 200
        )
        assert report["dataset_name"] == name and report["run"] == result
        assert report["metrics"] == {
            key: result.get(key, summary.get(key)) for key in METRICS
        }
        for text in (
            name,
            "Two receiver studies",
            "## Metrics",
            "## Tag breakdown",
            "## Item results",
            "P95 latency",
            QUESTION,
        ):
            assert text in report["markdown"]
    assert _expect(
        await client.get(
            runs_url,
            headers=viewer,
            params={"dataset_id": dataset_id, "status": "failed"},
        ),
        200,
    ) == {"total": 0, "items": []}

    async with sessions() as session:
        stored = await session.get(KbEvalRun, UUID(run_id))
        assert stored is not None and stored.status == "succeeded"
        assert {key: getattr(stored, key) for key in METRICS if key in result} == {
            key: result[key] for key in METRICS if key in result
        }
        assert (
            stored.summary == summary and stored.item_results == result["item_results"]
        )

    _expect(await client.delete(dataset_url, headers=auth), 204)
    _expect(await client.delete(f"{datasets_url}/{seed['id']}", headers=auth), 204)
    assert (
        _expect(await client.get(f"{runs_url}/{run_id}", headers=viewer), 404)["code"]
        == "KB_EVAL_RUN_NOT_FOUND"
    )
    async with sessions() as session:
        ids = [
            dataset_id,
            seed["id"],
            first["id"],
            second["id"],
            disposable["id"],
            run_id,
        ]
        audits = list(
            await session.scalars(select(AuditLog).where(AuditLog.resource_id.in_(ids)))
        )
    assert {entry.action for entry in audits} == {
        "kb.eval_dataset.seed_default",
        "kb.eval_dataset.create",
        "kb.eval_dataset.update",
        "kb.eval_dataset.delete",
        "kb.eval_item.create",
        "kb.eval_item.update",
        "kb.eval_item.delete",
        "kb.eval_run.trigger",
    }
    assert len(audits) == 12 and all(
        str(log.actor_user_id) == dataset["created_by_id"] for log in audits
    )


async def test_benchmark_cli_seeds_and_writes_utf8_lf_reports(
    service, literature, tmp_path
):
    app, _, _ = service
    options = {"settings": app.state.settings, "model_hub": app.state.model_hub}
    args = [
        "--seed",
        "--top-k",
        "2",
        "--channels",
        "keyword, vector, graph",
        "--no-rerank",
        "--approved-only",
        "--no-ragas",
    ]
    markdown_path = tmp_path / "评测.md"
    json_path = tmp_path / "评测.json"
    try:
        markdown = await run_benchmark_cli(
            [*args, "--dataset-name", uuid4().hex, "--output", str(markdown_path)],
            **options,
        )
        generated_json = await run_benchmark_cli(
            [
                *args,
                "--dataset-name",
                DEFAULT_GOLDEN_DATASET_NAME,
                "--format",
                "json",
                "--output",
                str(json_path),
            ],
            **options,
        )
        for path, content in ((markdown_path, markdown), (json_path, generated_json)):
            assert path.read_bytes() == content.encode("utf-8")
            assert b"\r" not in path.read_bytes() and content.endswith("\n")
        for text in (
            DEFAULT_GOLDEN_DATASET_NAME,
            "Recall",
            "Precision",
            "Faithfulness",
            "Citation Traceability",
            "P95 latency",
        ):
            assert text in markdown
        report = json.loads(generated_json)
        assert report["dataset_name"] == DEFAULT_GOLDEN_DATASET_NAME
        assert set(report["metrics"]) == METRICS
        assert report["run"]["status"] == "succeeded"
        summary = report["run"]["summary"]
        assert len(report["run"]["item_results"]) == summary["item_count"] >= 8
        assert summary["top_k"] == 2 and summary["channels"] == [
            "keyword",
            "vector",
            "graph",
        ]
        assert (
            summary["approved_only"]
            and not summary["use_rerank"]
            and not summary["prefer_ragas"]
        )
        assert not app.state.model_hub.rerank_inputs
        async with app.state.db.session_factory() as session:
            runs = list(
                await session.scalars(
                    select(KbEvalRun).where(
                        KbEvalRun.dataset_id == UUID(report["dataset_id"])
                    )
                )
            )
        assert len(runs) == 2 and all(run.status == "succeeded" for run in runs)
    finally:
        async with app.state.db.session_factory.begin() as session:
            await session.execute(
                delete(KbEvalDataset).where(
                    KbEvalDataset.name == DEFAULT_GOLDEN_DATASET_NAME
                )
            )


async def test_failed_run_remains_reportable(service, monkeypatch):
    _, client, roles = service
    editor = roles["kb_editor"]
    dataset = _expect(
        await client.post(
            f"{EVAL}/datasets", headers=editor, json={"name": uuid4().hex}
        ),
        201,
    )
    dataset_url = f"{EVAL}/datasets/{dataset['id']}"
    _expect(
        await client.post(
            f"{dataset_url}/items",
            headers=editor,
            json={"question": QUESTION, "ground_truth": "62 dB"},
        ),
        201,
    )
    observed = []

    async def fail_qa(session_factory, model_hub, request):
        async with session_factory() as session:
            row = await session.scalar(
                select(KbEvalRun).where(KbEvalRun.dataset_id == UUID(dataset["id"]))
            )
            assert row is not None
            observed.append(row.status)
            trigger = await session.scalar(
                select(AuditLog).where(
                    AuditLog.action == "kb.eval_run.trigger",
                    AuditLog.resource_id == str(row.id),
                )
            )
            assert trigger is not None
        raise RuntimeError("Upstream error")

    monkeypatch.setattr(evaluation, "answer_kb_question", fail_qa)
    try:
        result = _expect(
            await client.post(f"{dataset_url}/runs", headers=editor, json={}), 201
        )
        assert observed == ["running"]
        assert result["status"] == "failed" and result["finished_at"] is not None
        assert result["summary"]["error"] == "Evaluation failed (RuntimeError)."
        report = _expect(
            await client.get(
                f"{EVAL}/runs/{result['id']}/report", headers=roles["kb_viewer"]
            ),
            200,
        )
        assert report["metrics"] == dict.fromkeys(METRICS)
        assert "Evaluation failed (RuntimeError)." in report["markdown"]
    finally:
        _expect(await client.delete(dataset_url, headers=editor), 204)
