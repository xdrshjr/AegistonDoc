import asyncio
import logging
from contextlib import AsyncExitStack

import httpx
from kb_server.glossary import load_glossary_normalizer, seed_default_glossary
from kb_server.graph_store import lock_graph_writes, remove_unused_edges
from kb_server.knowledge_ops import record_knowledge_version, snapshot, sync_triple
from kb_server.models import KbConflict, KbDocument, KbDocumentChunk, KbTriple
from redis.asyncio import Redis
from shared_py import create_object_storage
from shared_py.ai_hub import ModelHub
from shared_py.db.session import DatabaseManager
from shared_py.storage import StorageError
from sqlalchemy import delete, or_, select

from .extractor import BGE_M3_MODEL, embed_chunks, extract_triples_for_chunks
from .parser import enrich_figures_with_vl, parse_document

logger = logging.getLogger(__name__)


async def _replace(session, doc, parsed, extracted, vectors, normalizer):
    await lock_graph_writes(session)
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
            embedding_model=BGE_M3_MODEL,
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
    doc.provenance = {k: v for k, v in doc.provenance.items() if k != "parse_error"}
    doc.provenance.update(
        parser_engine=parsed.parser_engine, parser_metadata=parsed.metadata
    )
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
    async with AsyncExitStack() as stack:
        db = DatabaseManager(settings.database_url)
        stack.push_async_callback(db.dispose)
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
                    vectors = await embed_chunks(parsed.chunks, model_hub)
                    await _replace(session, doc, parsed, extracted, vectors, normalizer)
            except Exception as exc:  # noqa: BLE001 - Persist failure after rolling back the savepoint.
                error = exc
                await session.refresh(doc)
                doc.parse_status = "failed"
                doc.provenance = {**doc.provenance, "parse_error": type(exc).__name__}
                if storage is not None:
                    for key in created_keys:
                        try:
                            await storage.delete(key)
                        except (OSError, StorageError):
                            logger.warning(
                                "Could not remove a figure from aborted parse %s",
                                document_id,
                            )
        if error:
            raise error
        return {"document_id": str(document_id), "status": "parsed"}
