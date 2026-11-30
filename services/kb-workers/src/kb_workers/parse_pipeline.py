import asyncio
from contextlib import AsyncExitStack

import httpx
import structlog
from fastapi import HTTPException
from kb_server.glossary import load_glossary_normalizer, seed_default_glossary
from kb_server.graph_store import lock_graph_writes, remove_unused_edges
from kb_server.knowledge_ops import record_knowledge_version, snapshot, sync_triple
from kb_server.models import KbConflict, KbDocument, KbDocumentChunk, KbTriple
from openai import APIError, APIStatusError
from redis.asyncio import Redis
from shared_py import configure_logging, create_object_storage
from shared_py.ai_hub import ModelHub
from shared_py.db.error_sink import database_lifespan
from shared_py.model_transport import (
    ERROR_SUMMARY_EXTENSION,
    redact_error_message,
    upstream_error_summary,
)
from shared_py.storage import StorageError
from sqlalchemy import delete, or_, select

from .extractor import embed_chunks, extract_triples_for_chunks, resolve_embedding_model
from .parser import enrich_figures_with_vl, parse_document

logger = structlog.get_logger(__name__, service="kb-workers")


def _parse_error_message(exc: Exception) -> str:
    request = None
    if isinstance(exc, (APIError, httpx.HTTPError)):
        try:
            request = exc.request
        except RuntimeError:
            pass

    if isinstance(exc, (APIStatusError, httpx.HTTPStatusError)):
        status = f"HTTP {exc.response.status_code}"
        summary = exc.response.extensions.get(ERROR_SUMMARY_EXTENSION)
        if isinstance(summary, str):
            summary = redact_error_message(summary, request)
        else:
            summary = ""
            if request is not None:
                try:
                    summary = upstream_error_summary(exc.response.text, request)
                except RuntimeError:
                    pass
    elif isinstance(exc, HTTPException):
        status = f"HTTP {exc.status_code}"
        summary = redact_error_message(str(exc.detail))
    else:
        return redact_error_message(str(exc), request) or type(exc).__name__
    return f"{status} · {summary}"[:500] if summary and summary != status else status


async def _replace(
    session, doc, parsed, extracted, vectors, normalizer, resolved_model_name
):
    await lock_graph_writes(session)
    if resolved_model_name and any(vector is not None for vector in vectors):
        mismatch = await session.scalar(
            select(KbDocumentChunk.id)
            .where(
                KbDocumentChunk.document_id != doc.id,
                KbDocumentChunk.embedding.is_not(None),
                KbDocumentChunk.embedding_model != "",
                KbDocumentChunk.embedding_model != resolved_model_name,
            )
            .limit(1)
        )
        if mismatch is not None:
            raise ValueError(
                "Embedding model mismatch with existing indexed chunks; rebuild vectors first"
            )
    chunks = list(
        await session.scalars(
            select(KbDocumentChunk)
            .where(KbDocumentChunk.document_id == doc.id)
            .order_by(KbDocumentChunk.chunk_index)
        )
    )
    triples = list(
        await session.scalars(select(KbTriple).where(KbTriple.document_id == doc.id))
    )
    edges = {t.age_edge_id for t in triples if t.age_edge_id}
    if chunks or triples:
        old = snapshot(doc)
        triple_ids = [triple.id for triple in triples]
        old_conflicts = await session.scalars(
            select(KbConflict)
            .where(
                or_(
                    KbConflict.triple_a_id.in_(triple_ids),
                    KbConflict.triple_b_id.in_(triple_ids),
                )
            )
            .with_for_update()
        )
        old.update(
            chunks=[snapshot(c) for c in chunks],
            triples=[snapshot(t) for t in triples],
            conflicts=[snapshot(conflict) for conflict in old_conflicts],
        )
        previous = await record_knowledge_version(
            session,
            entity_type="document",
            entity_id=doc.id,
            version_no=doc.version,
            snapshot=old,
            change_reason="Before reparse",
        )
        doc.version = previous.version_no + 1
        await session.execute(delete(KbTriple).where(KbTriple.document_id == doc.id))
        await session.execute(
            delete(KbDocumentChunk).where(KbDocumentChunk.document_id == doc.id)
        )
    by_index = {}
    for chunk, vector in zip(parsed.chunks, vectors, strict=True):
        row = KbDocumentChunk(
            **chunk.model_dump(exclude={"figure_bytes", "figure_mime_type"}),
            document_id=doc.id,
            embedding=vector,
            embedding_model=resolved_model_name if vector is not None else "",
        )
        by_index[chunk.chunk_index] = row
        session.add(row)
    await session.flush()
    new_triples = []
    for item in extracted:
        row = KbTriple(
            **item.model_dump(exclude={"chunk_index"}),
            document_id=doc.id,
            chunk_id=by_index[item.chunk_index].id,
            review_status="pending",
        )
        session.add(row)
        await sync_triple(session, row, normalizer)
        await session.refresh(row, ["updated_at"])
        new_triples.append(row)
    await remove_unused_edges(session, edges)
    doc.page_count = parsed.page_count
    doc.parse_status = "parsed"
    doc.provenance = {
        **{
            k: v
            for k, v in doc.provenance.items()
            if k not in {"parse_error", "parse_error_message"}
        },
        "parser_engine": parsed.parser_engine,
        "parser_metadata": parsed.metadata,
    }
    await session.flush()
    await session.refresh(doc)
    await record_knowledge_version(
        session,
        entity_type="document",
        entity_id=doc.id,
        version_no=doc.version,
        snapshot={
            **snapshot(doc),
            "chunk_count": len(by_index),
            "triple_count": len(extracted),
            "chunks": [snapshot(chunk) for chunk in by_index.values()],
            "triples": [snapshot(triple) for triple in new_triples],
        },
        change_reason="Parsed document",
    )


async def execute_parse_document(
    document_id,
    *,
    settings,
    storage=None,
    model_hub=None,
    parser=None,
    parsed=None,
    pending_only=False,
):
    configure_logging(settings)
    async with AsyncExitStack() as stack:
        db = await stack.enter_async_context(
            database_lifespan(settings.database_url, "kb-workers")
        )
        async with db.session_factory.begin() as session:
            doc = await session.get_one(KbDocument, document_id, with_for_update=True)
            if pending_only and doc.parse_status not in {"pending", "parsing"}:
                return {"document_id": str(document_id), "status": doc.parse_status}
            doc.parse_status = "parsing"
        error = None
        async with db.session_factory.begin() as session:
            doc = await session.get_one(KbDocument, document_id, with_for_update=True)
            if doc.parse_status != "parsing":
                return {"document_id": str(document_id), "status": doc.parse_status}
            created_keys = []
            try:
                async with session.begin_nested():
                    if storage is None or model_hub is None:
                        http = await stack.enter_async_context(httpx.AsyncClient())
                        if storage is None:
                            storage = create_object_storage(settings, http_client=http)
                        if model_hub is None:
                            cache = await stack.enter_async_context(
                                Redis.from_url(settings.redis_url)
                            )
                            model_hub = ModelHub(
                                settings, db.session_factory, cache, http
                            )
                    if doc.oss_key:
                        raw = await storage.get_bytes(doc.oss_key)
                        mime_type = doc.mime_type
                    else:
                        raw = (
                            doc.title + "\n" + str(doc.provenance.get("abstract", ""))
                        ).encode()
                        mime_type = "text/plain"
                    if parsed is None:
                        parse = (
                            getattr(parser, "parse", parser)
                            if parser
                            else parse_document
                        )
                        parsed = await asyncio.to_thread(parse, raw, mime_type)
                    else:
                        parsed = parsed.model_copy(deep=True)
                    for index, chunk in enumerate(parsed.chunks):
                        chunk.chunk_index = index
                    # A figure with no caption can gain text during enrichment.
                    embeddings, model_name = await resolve_embedding_model(model_hub)
                    await enrich_figures_with_vl(
                        parsed, storage, model_hub, doc.id, created_keys=created_keys
                    )
                    await seed_default_glossary(session)
                    normalizer = await load_glossary_normalizer(session)
                    for chunk in parsed.chunks:
                        normalized, terms = normalizer.normalize_text(chunk.content)
                        if terms:
                            chunk.structured_data["canonical_terms"] = terms
                            if chunk.content_type in {"figure", "text"}:
                                chunk.content = normalized
                    extracted = await extract_triples_for_chunks(
                        parsed.chunks, model_hub, normalizer
                    )
                    vectors = await embed_chunks(
                        parsed.chunks,
                        model_hub,
                        embedding_model=(embeddings, model_name),
                    )
                    await _replace(
                        session,
                        doc,
                        parsed,
                        extracted,
                        vectors,
                        normalizer,
                        model_name,
                    )
            except Exception as exc:
                error = exc
                logger.exception(
                    "Document parse failed",
                    document_id=str(document_id),
                    error_type=type(exc).__name__,
                )
                await session.refresh(doc)
                doc.parse_status = "failed"
                doc.provenance = {
                    **doc.provenance,
                    "parse_error": type(exc).__name__,
                    "parse_error_message": _parse_error_message(exc),
                }
                if storage is not None:
                    for key in created_keys:
                        try:
                            await storage.delete(key)
                        except (OSError, StorageError):
                            logger.warning(
                                "Could not remove a figure from aborted parse",
                                document_id=str(document_id),
                            )
        if error:
            raise error
        return {"document_id": str(document_id), "status": "parsed"}
