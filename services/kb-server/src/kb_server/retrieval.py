import asyncio
import math
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from time import perf_counter
from uuid import UUID

import structlog
from fastapi import HTTPException
from shared_py.ai_hub import ModelHub
from shared_py.model_transport import redact_error_message
from sqlalchemy import (
    cast,
    func,
    literal_column,
    or_,
    select,
    text,
    union_all,
)
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import defer

from .embedding import (
    EMBEDDING_ERRORS,
    resolve_embedding_model,
    validate_embedding_vector,
)
from .glossary import GlossaryNormalizer, load_glossary_normalizer
from .models import KbDocument, KbDocumentChunk
from .retrieval_conflicts import compare_metric_conflicts
from .retrieval_graph import find_seed_entities, graph_hits, graph_items
from .retrieval_schemas import (
    CHANNELS,
    ChannelName,
    ChannelScores,
    GraphEdgeItem,
    GraphNodeItem,
    RetrievedChunk,
    RetrieveRequest,
    RetrieveResponse,
)

UNCONFIGURED = (404, 409)
ChunkRank = tuple[UUID, float]
logger = structlog.get_logger(__name__)


@dataclass
class ChannelResult:
    ranking: list[ChunkRank] = field(default_factory=list)
    status: str = "ok"
    nodes: list[GraphNodeItem] = field(default_factory=list)
    edges: list[GraphEdgeItem] = field(default_factory=list)


@dataclass
class FusedCandidate:
    chunk_id: UUID
    channels: list[ChannelName]
    scores: ChannelScores


def elapsed_ms(start: float) -> float:
    return (perf_counter() - start) * 1000


@asynccontextmanager
async def read_session(session_factory: async_sessionmaker[AsyncSession]):
    async with session_factory() as session:
        await session.execute(text("SET TRANSACTION READ ONLY"))
        yield session


def keyword_terms(
    query: str, normalized: str, matched: Sequence[str], normalizer: GlossaryNormalizer
) -> list[str]:
    canonical_names = set(matched)
    terms = [query, normalized, *matched]
    terms.extend(
        alias
        for alias, canonical in normalizer.aliases.items()
        if canonical in canonical_names
    )
    tokens = re.findall(r"[\w-]{3,}", query)[:24]
    terms.extend(tokens)
    return list(dict.fromkeys(term.lower() for term in terms))


def reciprocal_rank_fusion(
    channel_rankings: Mapping[ChannelName, Sequence[ChunkRank]],
    *,
    k: int = 60,
    weights: Mapping[ChannelName, float] | None = None,
) -> list[FusedCandidate]:
    contributions: dict[UUID, dict[ChannelName, tuple[float, float]]] = {}
    for channel in CHANNELS:
        weight = weights.get(channel, 1.0) if weights is not None else 1.0
        seen = set()
        for position, (chunk_id, score) in enumerate(
            channel_rankings.get(channel, ()), 1
        ):
            if chunk_id in seen:
                continue
            seen.add(chunk_id)
            contributions.setdefault(chunk_id, {})[channel] = (
                score,
                weight / (k + position),
            )
    candidates = [
        FusedCandidate(
            chunk_id,
            list(matches),
            ChannelScores(
                **{channel: score for channel, (score, _) in matches.items()},
                rrf=math.fsum(rank for _, rank in matches.values()),
            ),
        )
        for chunk_id, matches in contributions.items()
    ]
    return sorted(candidates, key=lambda item: (-item.scores.rrf, item.chunk_id))


def _filters(request: RetrieveRequest):
    filters = []
    if request.doc_types:
        filters.append(KbDocument.doc_type.in_(request.doc_types))
    if request.content_types:
        filters.append(KbDocumentChunk.content_type.in_(request.content_types))
    if request.approved_only:
        filters.append(KbDocument.review_status == "approved")
    return filters


def _fulltext(column, terms: Sequence[str]):
    # Restrict query syntax to literal phrases. Use keyword mode for LaTeX
    # and an exact substring check for punctuation that tokenization drops.
    safe = [term for term in terms if re.fullmatch(r"[\w\s]+", term)]
    complex_terms = [term for term in terms if term not in safe]
    clauses = []
    if safe:
        quoted = " OR ".join(f'"{term}"' for term in safe)
        clauses.append(column.bool_op("&@~")(cast(quoted, column.type)))
    for term in complex_terms:
        clauses.append(column.bool_op("&@")(cast(term, column.type)))
        clauses.append(func.strpos(func.lower(column), term) > 0)
    return or_(*clauses)


async def _keyword_channel(
    session: AsyncSession, request: RetrieveRequest, terms: Sequence[str], limit: int
) -> ChannelResult:
    chunk_content = _fulltext(KbDocumentChunk.content, terms)
    chunk_latex = _fulltext(KbDocumentChunk.latex_content, terms)
    chunk_score = func.pgroonga_score(
        literal_column("kb_document_chunks.tableoid"),
        literal_column("kb_document_chunks.ctid"),
    )
    from_chunks = (
        select(
            KbDocumentChunk.id.label("chunk_id"),
            (1.0 + chunk_score).label("score"),
        )
        .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
        .where(or_(chunk_content, chunk_latex), *_filters(request))
    )
    from_titles = (
        select(
            KbDocumentChunk.id.label("chunk_id"),
            (
                2.0
                + 2
                * func.pgroonga_score(
                    literal_column("kb_documents.tableoid"),
                    literal_column("kb_documents.ctid"),
                )
            ).label("score"),
        )
        .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
        .where(_fulltext(KbDocument.title, terms), *_filters(request))
    )
    hits = union_all(from_chunks, from_titles).subquery()
    score = func.sum(hits.c.score)
    rows = await session.execute(
        select(hits.c.chunk_id, score)
        .group_by(hits.c.chunk_id)
        .order_by(score.desc(), hits.c.chunk_id)
        .limit(limit)
    )
    return ChannelResult([(chunk_id, float(value)) for chunk_id, value in rows])


async def _vector_channel(
    session_factory: async_sessionmaker[AsyncSession],
    model_hub: ModelHub,
    request: RetrieveRequest,
    limit: int,
) -> ChannelResult:
    try:
        embedding = await resolve_embedding_model(model_hub)
        vector = await embedding.client.aembed_query(request.query)
        validate_embedding_vector(vector)

        filters = _filters(request)
        if embedding.model_name:
            filters.append(KbDocumentChunk.embedding_model == embedding.model_name)
        distance = KbDocumentChunk.embedding.cosine_distance(vector)
        nearest = (
            select(KbDocumentChunk.id.label("chunk_id"), distance.label("distance"))
            .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
            .where(KbDocumentChunk.embedding.is_not(None), *filters)
            .order_by(distance)
            .limit(limit)
            .subquery()
        )
        async with read_session(session_factory) as session:
            rows = await session.execute(
                select(nearest.c.chunk_id, nearest.c.distance).order_by(
                    nearest.c.distance, nearest.c.chunk_id
                )
            )
        return ChannelResult(
            [
                (chunk_id, max(0.0, 1.0 - distance))
                for chunk_id, distance in rows
                if distance is not None and math.isfinite(distance)
            ]
        )
    except HTTPException as exc:
        if exc.status_code in UNCONFIGURED:
            return ChannelResult(status="unconfigured")
        raise
    except EMBEDDING_ERRORS as exc:
        logger.warning(
            "vector_channel_degraded",
            error_type=type(exc).__name__,
            detail=redact_error_message(str(exc)),
        )
        return ChannelResult(status="error")


async def _graph_channel(
    session: AsyncSession,
    request: RetrieveRequest,
    normalized: str,
    matched: list[str],
    normalizer: GlossaryNormalizer,
    limit: int,
) -> ChannelResult:
    seeds = await find_seed_entities(
        session,
        request.query,
        normalized,
        matched,
        normalizer,
        approved_only=request.approved_only,
    )
    hits = await graph_hits(
        session,
        seeds,
        max_hops=request.max_hops,
        path_limit=limit * 5,
        approved_only=request.approved_only,
    )
    if not hits:
        return ChannelResult()
    chunk_ids = {hit.triple.chunk_id for hit in hits if hit.triple.chunk_id is not None}
    eligible = set(
        await session.scalars(
            select(KbDocumentChunk.id)
            .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
            .where(KbDocumentChunk.id.in_(chunk_ids), *_filters(request))
        )
    )
    document_ids = {
        hit.triple.document_id for hit in hits if hit.triple.chunk_id is None
    }
    if document_ids and not request.content_types:
        document_filter = [
            KbDocument.id.in_(document_ids),
            *(
                [KbDocument.doc_type.in_(request.doc_types)]
                if request.doc_types
                else []
            ),
        ]
        if request.approved_only:
            document_filter.append(KbDocument.review_status == "approved")
        document_ids = set(
            await session.scalars(select(KbDocument.id).where(*document_filter))
        )
    else:
        document_ids.clear()
    scores: dict[UUID, float] = {}
    triples = []
    for hit in hits:
        chunk_id = hit.triple.chunk_id
        if chunk_id in eligible:
            assert chunk_id is not None
            score = (1.0 + math.log(hit.frequency)) / hit.hops
            scores[chunk_id] = max(scores.get(chunk_id, 0.0), score)
        elif chunk_id is not None or hit.triple.document_id not in document_ids:
            continue
        triples.append(hit.triple)
    nodes, edges = await graph_items(session, triples[:limit])
    ranking = sorted(scores.items(), key=lambda item: (-item[1], item[0]))
    return ChannelResult(ranking[:limit], nodes=nodes, edges=edges)


async def _timed_channel(
    run: Callable[[], Awaitable[ChannelResult]] | None,
) -> tuple[ChannelResult, float]:
    if run is None:
        return ChannelResult(status="disabled"), 0.0
    start = perf_counter()
    result = await run()
    return result, elapsed_ms(start)


async def rerank_candidates(
    model_hub: ModelHub,
    request: RetrieveRequest,
    items: list[RetrievedChunk],
) -> tuple[list[RetrievedChunk], bool]:
    if not request.use_rerank or not items:
        return items[: request.top_k], False
    docs = [
        "\n".join(
            filter(
                None,
                (
                    item.document_title,
                    item.section_path,
                    item.content,
                    item.latex_content,
                ),
            )
        )
        for item in items
    ]
    try:
        ranked = await model_hub.rerank(
            request.query, docs, top_n=request.top_k, slot_key="reranker"
        )
    except HTTPException as exc:
        if exc.status_code not in UNCONFIGURED:
            raise
        return items[: request.top_k], False
    ordered = []
    seen = set()
    for result in ranked:
        index = result.index
        if (
            index in seen
            or not 0 <= index < len(items)
            or not math.isfinite(result.relevance_score)
        ):
            continue
        seen.add(index)
        items[index].scores.rerank = result.relevance_score
        ordered.append(items[index])
    ordered.extend(item for index, item in enumerate(items) if index not in seen)
    return ordered[: request.top_k], bool(seen)


async def _load_chunks(
    session: AsyncSession,
    candidates: Sequence[FusedCandidate],
    request: RetrieveRequest,
) -> list[RetrievedChunk]:
    if not candidates:
        return []
    rows = {
        chunk.id: (chunk, doc)
        for chunk, doc in (
            await session.execute(
                select(KbDocumentChunk, KbDocument)
                .options(defer(KbDocumentChunk.embedding))
                .join(KbDocument, KbDocument.id == KbDocumentChunk.document_id)
                .where(
                    KbDocumentChunk.id.in_([item.chunk_id for item in candidates]),
                    *_filters(request),
                )
            )
        )
    }
    items = []
    for item in candidates:
        if item.chunk_id not in rows:
            continue
        chunk, doc = rows[item.chunk_id]
        items.append(
            RetrievedChunk(
                chunk_id=chunk.id,
                document_id=doc.id,
                document_title=doc.title,
                doc_type=doc.doc_type,
                venue=doc.venue,
                published_year=doc.published_year,
                doi=doc.doi,
                chunk_index=chunk.chunk_index,
                content_type=chunk.content_type,
                section_path=chunk.section_path,
                content=chunk.content,
                latex_content=chunk.latex_content,
                page_no=chunk.page_no,
                bbox=chunk.bbox,
                figure_oss_key=chunk.figure_oss_key,
                channels=item.channels,
                scores=item.scores,
            )
        )
    return items


async def hybrid_retrieve(
    session_factory: async_sessionmaker[AsyncSession],
    model_hub: ModelHub,
    request: RetrieveRequest,
) -> RetrieveResponse:
    start = perf_counter()
    async with read_session(session_factory) as session:
        normalizer = await load_glossary_normalizer(session)
    normalized, matched = normalizer.normalize_text(request.query)
    terms = keyword_terms(request.query, normalized, matched, normalizer)
    limit = max(request.top_k * 4, 20)

    async def keyword():
        async with read_session(session_factory) as session:
            return await _keyword_channel(session, request, terms, limit)

    async def vector():
        return await _vector_channel(session_factory, model_hub, request, limit)

    async def graph():
        async with read_session(session_factory) as session:
            return await _graph_channel(
                session, request, normalized, matched, normalizer, limit
            )

    runners = (keyword, vector, graph)
    results = await asyncio.gather(
        *(
            _timed_channel(run if name in request.channels else None)
            for name, run in zip(CHANNELS, runners, strict=True)
        ),
        return_exceptions=True,
    )
    by_channel = {}
    latencies = {}
    for name, result in zip(CHANNELS, results, strict=True):
        if isinstance(result, BaseException):
            raise result
        by_channel[name], latencies[name] = result
    candidates = reciprocal_rank_fusion(
        {name: result.ranking for name, result in by_channel.items()}
    )
    async with read_session(session_factory) as session:
        items = await _load_chunks(session, candidates[:limit], request)
    items, reranked = await rerank_candidates(model_hub, request, items)

    graph_result = by_channel["graph"]
    doc_ids = {item.document_id for item in items}
    doc_ids.update(edge.document_id for edge in graph_result.edges if edge.document_id)
    async with read_session(session_factory) as session:
        conflicts = await compare_metric_conflicts(
            session,
            {item.chunk_id for item in items},
            doc_ids,
            normalizer,
            approved_only=request.approved_only,
            doc_types=request.doc_types,
        )
    return RetrieveResponse(
        query=request.query,
        normalized_query=normalized,
        matched_terms=matched,
        items=items,
        graph_nodes=graph_result.nodes,
        graph_edges=graph_result.edges,
        conflicts=conflicts,
        reranked=reranked,
        channel_status={name: result.status for name, result in by_channel.items()},
        latency_ms=elapsed_ms(start),
        channel_latencies_ms=latencies,
    )
