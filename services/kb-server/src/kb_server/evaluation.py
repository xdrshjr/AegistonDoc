import asyncio
import math
import re
from collections import Counter, defaultdict
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from html import escape
from importlib import import_module
from importlib.util import find_spec
from statistics import fmean
from typing import Any
from unicodedata import normalize
from uuid import UUID

from langchain_core.language_models import BaseChatModel
from shared_py.ai_hub import ModelHub
from shared_py.auth.security import AuthError
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from structlog import get_logger

from .eval_schemas import (
    CreateEvalItemRequest,
    EvalItemInfo,
    EvalItemResult,
    EvalReportExport,
    EvalRunInfo,
    TriggerEvalRunRequest,
)
from .glossary import GlossaryNormalizer, load_glossary_normalizer
from .models import KbEvalDataset, KbEvalItem, KbEvalRun
from .rag_qa import _chat_model, answer_kb_question
from .retrieval_schemas import CitationItem, QaRequest, QaResponse, RetrievedChunk

DEFAULT_GOLDEN_DATASET_NAME = "信号处理领域黄金评测集 v1"
_log = get_logger(__name__)
_GOLDEN_ITEMS = (
    CreateEvalItemRequest(
        question="如何根据噪声系数（NF）估计 AD9361 接收链路的输出 SNR？为什么前置增益很重要？",
        ground_truth="按相同带宽和参考温度定义，输出 SNR（dB）等于输入 SNR（dB）减去级联 NF（dB）。"
        "Friis 公式用线性增益和噪声因子计算级联噪声，适当的低噪声前置增益能减小后续级的贡献。",
        expected_metrics={"terms": ["AD9361", "SNR", "NF", "Friis", "级联"]},
        tags=["receiver", "noise"],
    ),
    CreateEvalItemRequest(
        question="OFDM 的循环前缀怎样抑制多径引起的 BER 恶化？延迟扩展超过循环前缀时会怎样？",
        ground_truth="在定时正确且循环前缀覆盖信道有效时延扩展时，OFDM 的线性卷积在符号有效区间内"
        "表现为循环卷积，从而抑制符号间干扰，并可在子载波上做单抽头均衡。循环前缀不足会产生"
        "符号间干扰和载波间干扰，通常使 BER 升高。",
        expected_metrics={
            "terms": ["OFDM", "BER", "循环前缀", "时延扩展", "循环卷积", "均衡"]
        },
        tags=["ofdm", "multipath"],
    ),
    CreateEvalItemRequest(
        question="用 FFT 观察非整数周期信号时为什么会有频谱泄漏？窗函数在 FFT 和 FIR 中分别有什么作用？",
        ground_truth="有限观测长度使非整周期正弦的能量扩散到多个 FFT 频点。Hann 等窗可降低旁瓣，"
        "代价是主瓣展宽。FIR 窗法对理想冲激响应截断并加窗，窗的主瓣宽度和旁瓣水平影响过渡带宽和阻带衰减。",
        expected_metrics={"terms": ["FFT", "FIR", "Hann", "主瓣", "旁瓣", "阻带衰减"]},
        tags=["spectrum", "filtering"],
    ),
    CreateEvalItemRequest(
        question="LMS 自适应滤波如何选择步长？步长与收敛速度及稳态失调有什么关系？",
        ground_truth="对 w(n+1)=w(n)+μe(n)x(n) 的 LMS 更新，常见独立性假设下均值收敛要求"
        " 0 < μ < 2/λmax，其中 λmax 是输入相关矩阵的最大特征值。更大的步长通常加快初期收敛，"
        "但增大稳态失调，均方稳定条件可能更严格。",
        expected_metrics={
            "terms": ["LMS", "步长", "最大特征值", "稳态失调"],
            "values": [2],
        },
        tags=["filtering", "adaptive"],
    ),
    CreateEvalItemRequest(
        question="MUSIC 超分辨测向利用了什么正交关系？信源相干时为什么会失效？",
        ground_truth="MUSIC 对阵列样本协方差矩阵做特征分解，利用真实入射方向的导向矢量与噪声子空间"
        "正交形成谱峰。相干信源可导致信号协方差秩下降。对满足条件的阵列可先做空间平滑以恢复秩。",
        expected_metrics={
            "terms": ["MUSIC", "导向矢量", "噪声子空间", "特征分解", "空间平滑"]
        },
        tags=["array", "direction_finding"],
    ),
    CreateEvalItemRequest(
        question="CA-CFAR 如何设置检测阈值？靠近杂波边缘或多个目标时为什么可能偏离目标虚警率？",
        ground_truth="CA-CFAR 用训练单元估计背景功率，排除保护单元，再乘以由目标虚警概率和训练单元数决定的因子。"
        "独立指数背景功率下，N 个训练单元对应因子 N(Pfa^(-1/N)-1)。杂波边缘或目标污染会破坏同分布假设。",
        expected_metrics={
            "terms": ["CFAR", "训练单元", "保护单元", "虚警概率", "杂波边缘"]
        },
        tags=["detection", "radar"],
    ),
    CreateEvalItemRequest(
        question="SFDR 和 EVM 分别衡量接收机的什么特性？两者能否直接换算？",
        ground_truth="SFDR 比较基波与指定带宽内最大杂散的功率，常用 dBc。EVM 衡量接收符号相对理想星座点的"
        "误差矢量均方根相对于参考幅度的比例，常用百分比。噪声、相位误差和非线性均可影响 EVM，"
        "两者之间没有通用换算。",
        expected_metrics={
            "terms": ["SFDR", "EVM", "dBc", "最大杂散", "均方根", "星座"]
        },
        tags=["receiver", "dynamic_range"],
    ),
    CreateEvalItemRequest(
        question="一篇文献报告 OFDM 接收机在 AWGN 下 SNR 为 62 dB，另一篇在衰落下报告 48 dB。"
        "怎样比较并引用这两个结果？",
        ground_truth="应分别引用 AWGN 条件下的 62 dB 和衰落条件下的 48 dB，并核对测量带宽、"
        "估计方法和接收机配置。两者相差 14 dB，但测试条件不同，不能直接作为同条件性能差异。",
        expected_metrics={
            "terms": ["AWGN", "衰落", "SNR", "带宽"],
            "values": [62, 48, 14],
        },
        tags=["ofdm", "conflicts"],
    ),
)

_REFERENCE = re.compile(r"\[([0-9]+)\]")
_DISAGREEMENTS = re.compile(r"(?im)^[ \t]*Source disagreements:[ \t]*")
_EXTRACTIVE_HEADER = re.compile(r"(?m)^\[\d+\] [^\n]+ \(p\. \d+, [^\n]*\)\s*$")
_SENTENCE_BREAK = re.compile(r"(?<!\d)\.|\.(?!\d)|[。！？!?；;\n]+")
_NUMBER = re.compile(
    r"(?<![a-z0-9_.])[-+]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[-+]?[0-9]+)?"
)
_WORDS = re.compile(r"[a-z][a-z0-9_]*|[\u3400-\u9fff]+")
_STOP_WORDS = frozenset(
    [
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "been",
        "by",
        "for",
        "from",
        "has",
        "have",
        "in",
        "is",
        "it",
        "of",
        "on",
        "or",
        "that",
        "the",
        "their",
        "this",
        "to",
        "was",
        "were",
        "with",
        "which",
        "can",
        "could",
        "will",
        "would",
        "first",
        "second",
        "paper",
        "source",
        "reported",
        "reports",
        "report",
        "states",
        "stated",
        "found",
        "shows",
        "measured",
    ]
)
_METRIC_CONTAINERS = frozenset(
    [
        "terms",
        "keywords",
        "values",
        "metrics",
        "numbers",
        "key_terms",
        "key_points",
        "unit",
        "value",
    ]
)


async def seed_default_eval_dataset(
    session: AsyncSession, *, created_by_id: UUID | None = None
) -> KbEvalDataset:
    lookup = (
        select(KbEvalDataset)
        .where(KbEvalDataset.name == DEFAULT_GOLDEN_DATASET_NAME)
        .with_for_update()
    )
    create = (
        insert(KbEvalDataset)
        .values(
            name=DEFAULT_GOLDEN_DATASET_NAME,
            description="信号处理文献检索、问答、冲突对比与引用溯源的验收基准。",
            domain="signal_processing",
            created_by_id=created_by_id,
        )
        .on_conflict_do_nothing(index_elements=[KbEvalDataset.name])
        .returning(KbEvalDataset)
    )
    while True:
        if existing := await session.scalar(lookup):
            return existing
        if dataset := await session.scalar(create):
            break
    session.add_all(
        KbEvalItem(dataset_id=dataset.id, **item.model_dump()) for item in _GOLDEN_ITEMS
    )
    await session.flush()
    return dataset


def _normalized(text: str, normalizer: GlossaryNormalizer) -> tuple[str, list[str]]:
    normalized, terms = normalizer.normalize_text(normalize("NFKC", text))
    return " ".join(normalized.casefold().replace("−", "-").split()), terms


def _numbers(text: str) -> set[Decimal]:
    # Recognize decimal and scientific notation, omitting digits embedded in part names.
    numbers = set()
    for match in _NUMBER.finditer(text):
        try:
            numbers.add(Decimal(match[0]))
        except InvalidOperation:
            continue
    return numbers


def _tokens(text: str) -> set[str]:
    tokens = set()
    for word in _WORDS.findall(_NUMBER.sub(" ", text)):
        if word.isascii():
            if word not in _STOP_WORDS:
                tokens.add(word)
        elif len(word) == 1:
            tokens.add(word)
        else:
            tokens.update(word[index : index + 2] for index in range(len(word) - 1))
    return tokens


def _metric_points(value: Any) -> Iterator[str]:
    if isinstance(value, dict):
        for key, element in value.items():
            if key.casefold() not in _METRIC_CONTAINERS:
                yield key
            yield from _metric_points(element)
    elif isinstance(value, list):
        for element in value:
            yield from _metric_points(element)
    elif (
        isinstance(value, str)
        or type(value) is int
        or (isinstance(value, float) and math.isfinite(value))
    ):
        yield str(value)


def _term_pattern(term: str) -> re.Pattern[str]:
    # Whole ASCII tokens avoid matches such as BER inside October.
    start = r"(?<![a-z0-9_])" if term[0].isascii() and term[0].isalnum() else ""
    end = r"(?![a-z0-9_])" if term[-1].isascii() and term[-1].isalnum() else ""
    return re.compile(f"{start}{re.escape(term)}{end}")


def compute_retrieval_scores(
    expected_doc_ids: Sequence[str],
    expected_metrics: dict[str, Any],
    ground_truth: str,
    retrieved_chunks: Sequence[RetrievedChunk],
    normalizer: GlossaryNormalizer,
) -> tuple[float, float, list[str]]:
    if not retrieved_chunks:
        return 0.0, 0.0, []
    if expected_doc_ids:
        expected = {doc_id.strip().lower() for doc_id in expected_doc_ids}
        hits = [
            str(chunk.document_id)
            for chunk in retrieved_chunks
            if str(chunk.document_id) in expected
        ]
        matched = list(dict.fromkeys(hits))
        return len(matched) / len(expected), len(hits) / len(retrieved_chunks), matched

    normalized, glossary_terms = _normalized(ground_truth, normalizer)
    glossary_points = {term.casefold() for term in glossary_terms}
    metric_terms = set()
    numbers = _numbers(normalized)
    for point in _metric_points(expected_metrics):
        point, _ = _normalized(point, normalizer)
        if not point:
            continue
        if _NUMBER.fullmatch(point):
            numbers.update(_numbers(point))
        else:
            metric_terms.add(point)
    if not metric_terms:
        # Use the ground truth's other words when no explicit terms were supplied.
        for term in sorted(glossary_points, key=lambda term: (-len(term), term)):
            normalized = _term_pattern(term).sub(" ", normalized)
        metric_terms = _tokens(normalized)
    terms = glossary_points | metric_terms
    patterns = {term: _term_pattern(term) for term in terms}
    covered_terms: set[str] = set()
    covered_numbers: set[Decimal] = set()
    relevant = 0
    for chunk in retrieved_chunks:
        content, _ = _normalized(
            f"{chunk.content}\n{chunk.latex_content or ''}", normalizer
        )
        matched_terms = {
            term for term, pattern in patterns.items() if pattern.search(content)
        }
        matched_numbers = numbers & _numbers(content)
        covered_terms.update(matched_terms)
        covered_numbers.update(matched_numbers)
        relevant += bool(matched_terms or matched_numbers)
    recall = (len(covered_terms) + len(covered_numbers)) / (
        len(terms) + len(numbers) or 1
    )
    return recall, relevant / len(retrieved_chunks), []


def compute_citation_traceability(qa_response: QaResponse) -> tuple[float, int, int]:
    references = set(_REFERENCE.findall(qa_response.answer))
    indices = [str(cite.index) for cite in qa_response.citations]
    occurrences = Counter(indices)
    total = len(indices) + len(references.difference(indices))
    retrieved = {(chunk.document_id, chunk.chunk_id) for chunk in qa_response.retrieved}
    traceable = sum(
        cite.index > 0
        and index in references
        and occurrences[index] == 1
        and (cite.document_id, cite.chunk_id) in retrieved
        and cite.page_no >= 1
        and cite.bbox is not None
        and len(cite.bbox) == 4
        and all(map(math.isfinite, cite.bbox))
        and bool(cite.quote.strip() or (cite.latex_content or "").strip())
        for cite, index in zip(qa_response.citations, indices, strict=True)
    )
    return traceable / total if total else 0.0, total, traceable


async def evaluate_faithfulness_with_ragas(
    answer: str, contexts: Sequence[str], chat_model: BaseChatModel
) -> float:
    # The LangChain wrapper keeps ModelHub's configured transport, rate limits and audit.
    sample = import_module("ragas.dataset_schema").SingleTurnSample(
        response=answer, retrieved_contexts=list(contexts)
    )
    wrapper = import_module("ragas.llms").LangchainLLMWrapper(chat_model)
    metric = import_module("ragas.metrics").Faithfulness(llm=wrapper)
    return float(await metric.single_turn_ascore(sample))


def _citation_text(citation: CitationItem) -> str:
    return f"{citation.quote}\n{citation.latex_content or ''}".strip()


def _builtin_faithfulness(
    body: str, contexts: dict[str, str], normalizer: GlossaryNormalizer
) -> float:
    evidence = {}
    for index, context in contexts.items():
        normalized, terms = _normalized(context, normalizer)
        evidence[index] = (_tokens(normalized), _numbers(normalized), set(terms))

    scores = []
    # QA can append inline markers after a synthesized sentence's closing punctuation.
    body = re.sub(r"([。.!?！？])[ \t]+((?:\[[0-9]+\][ \t]*)+)", r" \2\1 ", body)
    for sentence in _SENTENCE_BREAK.split(body):
        referenced = list(dict.fromkeys(_REFERENCE.findall(sentence)))
        normalized, terms = _normalized(_REFERENCE.sub("", sentence), normalizer)
        words, numbers = _tokens(normalized), _numbers(normalized)
        if not (words or numbers or terms):
            continue
        selected = (
            [evidence[index] for index in referenced if index in evidence]
            if referenced
            else list(evidence.values())
        )
        context_words = set().union(*(item[0] for item in selected))
        context_numbers = set().union(*(item[1] for item in selected))
        context_terms = set().union(*(item[2] for item in selected))
        if numbers - context_numbers or set(terms) - context_terms:
            scores.append(0.0)
        else:
            scores.append(
                len(words & context_words) / len(words)
                if words
                else float(bool(selected))
            )
    return fmean(scores) if scores else 0.0


async def _score_faithfulness(
    answer: str,
    citations: Sequence[CitationItem],
    normalizer: GlossaryNormalizer,
    *,
    model_hub: ModelHub | None,
    prefer_ragas: bool,
) -> tuple[float, bool]:
    body = _EXTRACTIVE_HEADER.sub(
        "", _DISAGREEMENTS.split(answer, maxsplit=1)[0]
    ).strip()
    contexts = {
        str(cite.index): context
        for cite in citations
        if (context := _citation_text(cite))
    }
    if not body or not contexts:
        return 0.0, False
    if prefer_ragas and model_hub is not None:
        try:
            if (
                find_spec("ragas") is not None
                and (chat_model := await _chat_model(model_hub)) is not None
            ):
                score = await evaluate_faithfulness_with_ragas(
                    _REFERENCE.sub("", body), list(contexts.values()), chat_model
                )
                if math.isfinite(score) and 0 <= score <= 1:
                    return score, True
        except Exception as exc:  # noqa: BLE001 - optional integrations fail open to grounded scoring.
            _log.debug("kb_eval_ragas_fallback", error_type=type(exc).__name__)
    return _builtin_faithfulness(body, contexts, normalizer), False


async def compute_faithfulness(
    answer: str,
    citations: Sequence[CitationItem],
    normalizer: GlossaryNormalizer,
    *,
    model_hub: ModelHub | None = None,
    prefer_ragas: bool = True,
) -> float:
    score, _ = await _score_faithfulness(
        answer, citations, normalizer, model_hub=model_hub, prefer_ragas=prefer_ragas
    )
    return score


def percentile(values: Sequence[float], q: float) -> float:
    """Linearly interpolate the quantile q, expressed in the range [0, 1]."""
    if not 0 <= q <= 1:
        raise ValueError("q must be between 0 and 1")
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = (len(ordered) - 1) * q
    lower, upper = math.floor(rank), math.ceil(rank)
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (rank - lower)


_RATE_METRICS = ("recall", "precision", "faithfulness", "citation_traceability")


def _aggregate(results: Sequence[EvalItemResult]) -> dict[str, float]:
    latencies = [item.latency_ms for item in results]
    return {
        **{
            metric: fmean(getattr(item, metric) for item in results)
            for metric in _RATE_METRICS
        },
        "p95_latency_ms": percentile(latencies, 0.95),
        "p50_latency_ms": percentile(latencies, 0.50),
        "avg_latency_ms": fmean(latencies),
    }


async def run_eval_dataset(
    session_factory: async_sessionmaker[AsyncSession],
    model_hub: ModelHub,
    dataset_id: UUID,
    config: TriggerEvalRunRequest,
    *,
    triggered_by_id: UUID | None = None,
    on_started: Callable[[AsyncSession, KbEvalRun], None] | None = None,
) -> KbEvalRun:
    async with session_factory.begin() as session:
        dataset = await session.get(KbEvalDataset, dataset_id, with_for_update=True)
        if dataset is None:
            raise AuthError(
                404, "KB_EVAL_DATASET_NOT_FOUND", "Evaluation dataset not found"
            )
        rows = await session.scalars(
            select(KbEvalItem)
            .where(KbEvalItem.dataset_id == dataset_id)
            .order_by(KbEvalItem.created_at, KbEvalItem.id)
        )
        items = [EvalItemInfo.model_validate(row) for row in rows]
        if not items:
            raise AuthError(
                422, "KB_EVAL_DATASET_EMPTY", "Evaluation dataset has no items"
            )
        summary = config.model_dump(mode="json")
        summary["item_count"] = len(items)
        run = KbEvalRun(
            dataset_id=dataset_id,
            status="running",
            started_at=datetime.now(UTC),
            triggered_by_id=triggered_by_id,
            summary=summary,
        )
        session.add(run)
        await session.flush()
        run_id = run.id
        if on_started is not None:
            on_started(session, run)

    results = []
    ragas_count = 0
    failure: Exception | asyncio.CancelledError | None = None
    try:
        async with session_factory() as session:
            normalizer = await load_glossary_normalizer(session)
        for item in items:
            qa = await answer_kb_question(
                session_factory,
                model_hub,
                QaRequest(
                    query=item.question,
                    top_k=config.top_k,
                    channels=config.channels,
                    use_rerank=config.use_rerank,
                    approved_only=config.approved_only,
                ),
            )
            recall, precision, matched = compute_retrieval_scores(
                item.expected_doc_ids,
                item.expected_metrics,
                item.ground_truth,
                qa.retrieved,
                normalizer,
            )
            traceability, citations, traceable = compute_citation_traceability(qa)
            faithfulness, used_ragas = await _score_faithfulness(
                qa.answer,
                qa.citations,
                normalizer,
                model_hub=model_hub,
                prefer_ragas=config.prefer_ragas,
            )
            ragas_count += used_ragas
            results.append(
                EvalItemResult(
                    item_id=item.id,
                    question=item.question,
                    answer=qa.answer,
                    recall=recall,
                    precision=precision,
                    faithfulness=faithfulness,
                    citation_traceability=traceability,
                    latency_ms=qa.latency_ms,
                    retrieved_doc_ids=list(
                        dict.fromkeys(str(chunk.document_id) for chunk in qa.retrieved)
                    ),
                    matched_expected_doc_ids=matched,
                    citation_count=citations,
                    traceable_citation_count=traceable,
                    conflict_count=len(qa.conflicts),
                    synthesized_by=qa.synthesized_by,
                    tags=item.tags,
                )
            )
    except (Exception, asyncio.CancelledError) as exc:  # noqa: BLE001 - persist the terminal state before returning.
        failure = exc

    groups: dict[str, list[EvalItemResult]] = defaultdict(list)
    for item in results:
        for tag in dict.fromkeys(item.tags):
            groups[tag].append(item)
    summary.update(
        evaluator="ragas" if ragas_count else "builtin_grounded",
        ragas_item_count=ragas_count,
        conflicts_detected=sum(item.conflict_count for item in results),
        tag_breakdown={tag: _aggregate(group) for tag, group in sorted(groups.items())},
    )
    async with session_factory.begin() as session:
        persisted = await session.get(KbEvalRun, run_id, with_for_update=True)
        if persisted is None:
            raise AuthError(404, "KB_EVAL_RUN_NOT_FOUND", "Evaluation run not found")
        persisted.status = "failed" if failure is not None else "succeeded"
        if failure is None:
            metrics = _aggregate(results)
            for field in (*_RATE_METRICS, "p95_latency_ms"):
                setattr(persisted, field, metrics[field])
            summary.update(
                p50_latency_ms=metrics["p50_latency_ms"],
                avg_latency_ms=metrics["avg_latency_ms"],
            )
        else:
            summary.update(
                error=f"Evaluation failed ({type(failure).__name__}).",
                p50_latency_ms=None,
                avg_latency_ms=None,
            )
        persisted.summary = summary
        persisted.item_results = [result.model_dump(mode="json") for result in results]
        persisted.finished_at = datetime.now(UTC)
        await session.flush()
        session.expunge(persisted)
    if isinstance(failure, asyncio.CancelledError):
        raise failure
    return persisted


def _report_metrics(run: KbEvalRun) -> dict[str, float | None]:
    return {
        **{name: getattr(run, name) for name in (*_RATE_METRICS, "p95_latency_ms")},
        "p50_latency_ms": run.summary.get("p50_latency_ms"),
        "avg_latency_ms": run.summary.get("avg_latency_ms"),
    }


def _cell(value: object) -> str:
    escaped = escape(str(value), quote=False)
    escaped = re.sub(r"([\\|\x60\[\]*_])", r"\\\1", escaped)
    return "<br>".join(escaped.splitlines())


def _formatted(value: float | None, *, latency: bool = False) -> str:
    if value is None:
        return "—"
    return f"{value:.2f} ms" if latency else f"{value:.4f}"


def render_eval_report_markdown(dataset: KbEvalDataset, run: KbEvalRun) -> str:
    metrics = _report_metrics(run)
    labels = {
        "recall": "Recall",
        "precision": "Precision",
        "faithfulness": "Faithfulness",
        "citation_traceability": "Citation Traceability",
        "p95_latency_ms": "P95 latency",
        "p50_latency_ms": "P50 latency",
        "avg_latency_ms": "Average latency",
    }
    score_columns = "| Recall | Precision | Faithfulness | Citation Traceability |"
    lines = [
        "# Knowledge Base Evaluation Report",
        "",
        f"- Dataset: {_cell(dataset.name)} ({dataset.id})",
        f"- Domain: {_cell(dataset.domain)}",
        f"- Description: {_cell(dataset.description)}",
        f"- Run: {run.id}",
        f"- Status: {_cell(run.status)}",
        f"- Evaluator: {_cell(run.summary.get('evaluator', '—'))}",
        f"- Items scored by Ragas: {run.summary.get('ragas_item_count', 0)}",
        f"- Items: {run.summary.get('item_count', len(run.item_results))}",
        f"- Conflicts detected: {run.summary.get('conflicts_detected', 0)}",
        f"- Started: {run.started_at.isoformat() if run.started_at else '—'}",
        f"- Finished: {run.finished_at.isoformat() if run.finished_at else '—'}",
    ]
    if error := run.summary.get("error"):
        lines.append(f"- Error: {_cell(error)}")
    lines.extend(["", "## Metrics", "", "| Metric | Value |", "| --- | --- |"])
    for key, label in labels.items():
        value = _formatted(metrics[key], latency=key.endswith("_ms"))
        lines.append(f"| {label} | {value} |")
    lines.extend(
        [
            "",
            "## Tag breakdown",
            "",
            f"| Tag {score_columns} P95 latency |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for tag, group in sorted(run.summary.get("tag_breakdown", {}).items()):
        values = " | ".join(_formatted(group.get(key)) for key in _RATE_METRICS)
        p95 = _formatted(group.get("p95_latency_ms"), latency=True)
        lines.append(f"| {_cell(tag)} | {values} | {p95} |")
    lines.extend(
        [
            "",
            "## Item results",
            "",
            f"| Question | Answer | Tags {score_columns} Latency | Traceable citations | Conflicts |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )
    for result in run.item_results:
        item = EvalItemResult.model_validate(result)
        values = " | ".join(_formatted(getattr(item, key)) for key in _RATE_METRICS)
        lines.append(
            f"| {_cell(item.question)} | {_cell(item.answer)} | {_cell(', '.join(item.tags))} "
            f"| {values} | {_formatted(item.latency_ms, latency=True)} "
            f"| {item.traceable_citation_count}/{item.citation_count} | {item.conflict_count} |"
        )
    return "\n".join(lines) + "\n"


def build_eval_report(dataset: KbEvalDataset, run: KbEvalRun) -> EvalReportExport:
    return EvalReportExport(
        run_id=run.id,
        dataset_id=dataset.id,
        dataset_name=dataset.name,
        generated_at=datetime.now(UTC),
        metrics=_report_metrics(run),
        markdown=render_eval_report_markdown(dataset, run),
        run=EvalRunInfo.model_validate(run),
    )
