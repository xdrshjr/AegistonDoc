from datetime import UTC, datetime
from importlib.machinery import ModuleSpec
from typing import cast
from uuid import UUID, uuid4

import pytest
from kb_server import evaluation
from kb_server.eval_schemas import (
    CreateEvalDatasetRequest,
    CreateEvalItemRequest,
    EvalItemResult,
    TriggerEvalRunRequest,
    UpdateEvalDatasetRequest,
    UpdateEvalItemRequest,
)
from kb_server.evaluation import (
    compute_citation_traceability,
    compute_faithfulness,
    compute_retrieval_scores,
    percentile,
    render_eval_report_markdown,
)
from kb_server.glossary import GlossaryNormalizer
from kb_server.models import KbEvalDataset, KbEvalRun
from kb_server.retrieval_schemas import (
    ChannelScores,
    CitationItem,
    QaResponse,
    RetrievedChunk,
)
from pydantic import ValidationError
from shared_py.ai_hub import ModelHub


def _chunk(document_id: UUID, content: str) -> RetrievedChunk:
    return RetrievedChunk(
        chunk_id=uuid4(),
        document_id=document_id,
        document_title="Receiver experiments",
        doc_type="paper",
        venue="",
        published_year=None,
        doi=None,
        chunk_index=0,
        content_type="text",
        section_path="Results",
        content=content,
        latex_content=None,
        page_no=3,
        bbox=[0, 0, 10, 12],
        figure_oss_key=None,
        channels=["keyword"],
        scores=ChannelScores(rrf=1.0),
    )


def _citation(chunk: RetrievedChunk, index: int = 1) -> CitationItem:
    return CitationItem(
        index=index,
        chunk_id=chunk.chunk_id,
        document_id=chunk.document_id,
        document_title=chunk.document_title,
        page_no=chunk.page_no,
        bbox=chunk.bbox,
        section_path=chunk.section_path,
        quote=chunk.content,
    )


def test_eval_request_validation():
    assert CreateEvalDatasetRequest(name="  Study  ").name == "Study"
    item = CreateEvalItemRequest(
        question="  What is SNR? ",
        ground_truth="  Signal to noise. ",
        tags=["radio", " radio ", "", " \t", "test"],
    )
    assert item.question == "What is SNR?" and item.ground_truth == "Signal to noise."
    assert item.tags == ["radio", "test"]
    assert UpdateEvalItemRequest(tags=[]).model_dump(exclude_unset=True) == {"tags": []}
    assert UpdateEvalDatasetRequest(description="").model_dump(exclude_unset=True) == {
        "description": ""
    }
    assert TriggerEvalRunRequest(channels=["graph", "graph", "vector"]).channels == [
        "graph",
        "vector",
    ]
    for schema, data in (
        (CreateEvalDatasetRequest, {"name": " "}),
        (UpdateEvalDatasetRequest, {"domain": None}),
        (UpdateEvalItemRequest, {"tags": None}),
        (UpdateEvalItemRequest, {"ground_truth": "  "}),
        (TriggerEvalRunRequest, {"channels": []}),
    ):
        with pytest.raises(ValidationError):
            schema.model_validate(data)


def test_retrieval_scores_use_unique_documents_for_recall_and_chunks_for_precision():
    expected, missing, irrelevant = uuid4(), uuid4(), uuid4()
    chunks = [
        _chunk(expected, "one"),
        _chunk(irrelevant, "two"),
        _chunk(expected, "three"),
    ]
    normalizer = GlossaryNormalizer()
    expected_ids = [str(expected).upper(), str(missing), str(expected)]
    assert compute_retrieval_scores(expected_ids, {}, "", chunks, normalizer) == (
        0.5,
        2 / 3,
        [str(expected)],
    )
    assert compute_retrieval_scores(expected_ids, {}, "", [], normalizer) == (0, 0, [])


def test_retrieval_scores_use_glossary_expected_terms_and_numbers_without_document_ids():
    chunks = [
        _chunk(uuid4(), "The receiver's 信噪比 was 62.0 dB."),
        _chunk(uuid4(), "The experiment used a Hann window."),
        _chunk(uuid4(), "An unrelated October measurement."),
    ]
    assert compute_retrieval_scores(
        [],
        {"terms": ["Hann", "BER"], "values": [62]},
        "The SNR was 62 dB.",
        chunks,
        GlossaryNormalizer(),
    ) == (0.75, 2 / 3, [])
    assert compute_retrieval_scores(
        [], {}, "Frequency leakage", [_chunk(uuid4(), "Leakage")], GlossaryNormalizer()
    ) == (0.5, 1.0, [])
    assert compute_retrieval_scores(
        [],
        {},
        "OFDM cyclic prefix",
        [_chunk(uuid4(), "正交频分复用")],
        GlossaryNormalizer(),
    ) == (1 / 3, 1.0, [])


async def test_builtin_faithfulness_penalizes_unsupported_numbers_and_terms():
    chunk = _chunk(uuid4(), "The AD9361 receiver reports 信噪比 of 62.0 dB.")
    cite = _citation(chunk)
    normalizer = GlossaryNormalizer()
    answer = "The AD9361 receiver reports an SNR of 62 dB [1]."
    assert (
        await compute_faithfulness(
            answer + "\n\nSource disagreements:\nAnother study reports 48 dB.",
            [cite],
            normalizer,
            prefer_ragas=False,
        )
        == 1.0
    )
    hallucination = answer.replace("62", "620")
    assert await compute_faithfulness(hallucination, [cite], normalizer) == 0.0
    assert (
        await compute_faithfulness(answer.replace("SNR", "EVM"), [cite], normalizer)
        == 0.0
    )
    assert await compute_faithfulness(answer, [], normalizer) == 0.0

    other = _citation(_chunk(uuid4(), "The AD9361 receiver reports a 620 dB SNR."), 2)
    assert await compute_faithfulness(hallucination, [cite, other], normalizer) == 0.0


async def test_faithfulness_ragas_delegation_and_failure_fallback(monkeypatch):
    class Hub:
        def __init__(self):
            self.model = object()
            self.slots = []

        async def get_chat_model(self, slot_key):
            self.slots.append(slot_key)
            return self.model

    hub = Hub()
    answer = "The SNR was 62 dB [1]."
    cite = _citation(_chunk(uuid4(), "The SNR was 62 dB."))
    calls = []

    async def score(body, contexts, model):
        calls.append(body)
        assert "Source disagreements" not in body
        assert contexts == [cite.quote] and model is hub.model
        if len(calls) > 1:
            raise RuntimeError("Evaluator unavailable")
        return 0.75

    monkeypatch.setattr(evaluation, "find_spec", lambda name: ModuleSpec(name, None))
    monkeypatch.setattr(evaluation, "evaluate_faithfulness_with_ragas", score)
    model_hub = cast(ModelHub, hub)
    normalizer = GlossaryNormalizer()
    assert (
        await compute_faithfulness(
            answer + "\n\nSource disagreements:\nTest",
            [cite],
            normalizer,
            model_hub=model_hub,
        )
        == 0.75
    )
    assert (
        await compute_faithfulness(answer, [cite], normalizer, model_hub=model_hub)
        == 1.0
    )
    assert (
        await compute_faithfulness(
            answer, [cite], normalizer, prefer_ragas=False, model_hub=model_hub
        )
        == 1.0
    )
    monkeypatch.setattr(evaluation, "find_spec", lambda _: None)
    assert (
        await compute_faithfulness(answer, [cite], normalizer, model_hub=model_hub)
        == 1.0
    )
    assert hub.slots == ["kb_chat", "kb_chat"] and len(calls) == 2


def test_citation_traceability_requires_inline_and_retrieved_evidence():
    chunk = _chunk(uuid4(), "SNR = 62 dB.")
    cite = _citation(chunk)
    qa = QaResponse(
        query="SNR?",
        answer="SNR = 62 dB [1].",
        citations=[cite],
        conflicts=[],
        retrieved=[chunk],
        synthesized_by="llm",
        latency_ms=1.0,
    )
    assert compute_citation_traceability(qa) == (1.0, 1, 1)
    assert compute_citation_traceability(
        qa.model_copy(update={"answer": "[1] [99] [1]"})
    ) == (0.5, 2, 1)
    assert compute_citation_traceability(
        qa.model_copy(update={"answer": "No inline citation"})
    ) == (0, 1, 0)
    assert compute_citation_traceability(
        qa.model_copy(update={"answer": "", "citations": []})
    ) == (0, 0, 0)
    for invalid in (
        {"bbox": None},
        {"bbox": [1, 2, 3, float("inf")]},
        {"bbox": [1, 2, 3]},
        {"page_no": 0},
        {"chunk_id": uuid4()},
        {"document_id": uuid4()},
        {"quote": " "},
    ):
        assert compute_citation_traceability(
            qa.model_copy(update={"citations": [cite.model_copy(update=invalid)]})
        ) == (0.0, 1, 0)


@pytest.mark.parametrize(
    ("values", "q", "expected"),
    [
        ([], 0.95, 0),
        ([15], 0.95, 15),
        ([40, 20], 0.95, 39),
        (list(range(20, 0, -1)), 0.95, 19.05),
        ([40, 20], 0.50, 30),
    ],
)
def test_percentile(values, q, expected):
    assert percentile(values, q) == pytest.approx(expected)


def test_render_eval_report_markdown():
    now = datetime.now(UTC)
    dataset = KbEvalDataset(
        id=uuid4(),
        name="信号处理验收",
        domain="signal_processing",
        description="Grounded QA",
    )
    item = EvalItemResult(
        item_id=uuid4(),
        question="SNR | NF?",
        answer="62 dB [1].\nSecond line.",
        recall=1.0,
        precision=0.5,
        faithfulness=1.0,
        citation_traceability=1.0,
        latency_ms=25,
        retrieved_doc_ids=[],
        matched_expected_doc_ids=[],
        citation_count=1,
        traceable_citation_count=1,
        conflict_count=1,
        synthesized_by="llm",
        tags=["receiver"],
    )
    run = KbEvalRun(
        id=uuid4(),
        dataset_id=dataset.id,
        status="succeeded",
        recall=1.0,
        precision=0.5,
        faithfulness=1.0,
        citation_traceability=1.0,
        p95_latency_ms=25,
        item_results=[item.model_dump(mode="json")],
        started_at=now,
        finished_at=now,
        summary={
            "evaluator": "builtin_grounded",
            "item_count": 1,
            "p50_latency_ms": 25,
            "avg_latency_ms": 25,
            "tag_breakdown": {
                "receiver": {"recall": 1.0, "precision": 0.5, "p95_latency_ms": 25}
            },
        },
    )
    report = render_eval_report_markdown(dataset, run)
    for value in (
        "信号处理验收",
        str(run.id),
        "## Metrics",
        "## Tag breakdown",
        "## Item results",
        "Recall",
        "Precision",
        "Faithfulness",
        "Citation Traceability",
        "P95 latency",
        "| receiver |",
        r"SNR \| NF?",
        r"62 dB \[1\].<br>Second line.",
        "| 1/1 |",
    ):
        assert value in report
    assert report.endswith("\n") and "\r" not in report
