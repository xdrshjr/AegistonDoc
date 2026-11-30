from datetime import UTC, datetime
from pathlib import PurePosixPath
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from shared_py.ai_hub import ModelHub
from shared_py.auth.accounts import audit
from shared_py.auth.admin import Paging
from shared_py.auth.dependencies import Session
from shared_py.auth.schemas import Page
from shared_py.auth.security import AuthError
from shared_py.db.models import AiModelSlot
from shared_py.model_slots import StoredSlot
from shared_py.storage import PresignedUrl
from sqlalchemy import String, case, cast, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from .crawl_routes import Editor, KbDocumentInfo, Reader
from .embedding import (
    EMBEDDING_ERRORS,
    ResolvedEmbedding,
    resolve_embedding_model,
    validate_embedding_vector,
)
from .glossary import load_glossary_normalizer
from .graph_store import lock_graph_writes, remove_unused_edges
from .knowledge_ops import (
    clear_open_conflicts,
    record_knowledge_version,
    snapshot,
    sync_triple,
)
from .models import (
    KbConflict,
    KbDocument,
    KbDocumentChunk,
    KbGlossaryTerm,
    KbKnowledgeVersion,
    KbTriple,
)
from .review_schemas import (
    CreateKbGlossaryTerm,
    CreateKbTriple,
    KbConflictInfo,
    KbDocumentChunkInfo,
    KbDocumentDetail,
    KbEmbeddingSpaceSummary,
    KbGlossaryTermInfo,
    KbKnowledgeVersionInfo,
    KbTripleInfo,
    ParseDispatchResponse,
    ReembedDocumentResponse,
    ResolveKbConflict,
    ReviewDocument,
    ReviewTriple,
    UpdateKbChunk,
    UpdateKbGlossaryTerm,
)
from .task_dispatcher import TaskDispatcher


async def _get[T](
    session: Session, model: type[T], ident: UUID, kind: str, *, lock=False
) -> T:
    row = await session.get(model, ident, with_for_update=lock)
    if row is None:
        raise AuthError(
            404, f"KB_{kind.upper()}_NOT_FOUND", f"{kind.title()} not found"
        )
    return row


async def _lock_child(session, model, ident, kind):
    row = await _get(session, model, ident, kind)
    await _get(session, KbDocument, row.document_id, "document", lock=True)
    if model is KbTriple:
        await lock_graph_writes(session)
    return await _get(session, model, ident, kind, lock=True)


async def _lock_reembed_document(session: AsyncSession, doc_id: UUID) -> None:
    document = await _get(session, KbDocument, doc_id, "document", lock=True)
    if document.parse_status == "parsing":
        raise AuthError(409, "KB_DOCUMENT_PARSING", "Document is being parsed")


def _missing_chunks(doc_id: UUID):
    return (
        select(KbDocumentChunk)
        .where(
            KbDocumentChunk.document_id == doc_id,
            KbDocumentChunk.embedding.is_(None),
        )
        .order_by(KbDocumentChunk.chunk_index)
    )


async def _check_embedding_model(
    session: AsyncSession, model_name: str, exclude_chunk_id: UUID | None
) -> None:
    query = select(KbDocumentChunk.id).where(
        KbDocumentChunk.embedding.is_not(None),
        KbDocumentChunk.embedding_model.not_in(("", model_name)),
    )
    if exclude_chunk_id is not None:
        query = query.where(KbDocumentChunk.id != exclude_chunk_id)
    if await session.scalar(query.limit(1)) is not None:
        raise AuthError(
            409,
            "KB_EMBEDDING_MODEL_MISMATCH",
            "Existing chunks use a different embedding model; rebuild vectors first",
        )


async def _reembed_vectors(
    hub: ModelHub,
    sessions: async_sessionmaker[AsyncSession],
    texts: list[str],
    *,
    exclude_chunk_id: UUID | None = None,
) -> tuple[ResolvedEmbedding, list[list[float]]]:
    try:
        try:
            embedding = await resolve_embedding_model(hub)
        except HTTPException as exc:
            if exc.status_code not in (404, 409):
                raise
            raise AuthError(
                409, "KB_EMBEDDING_UNCONFIGURED", "Embedding slot is unavailable"
            ) from exc
        if not embedding.model_name:
            raise AuthError(
                409, "KB_EMBEDDING_UNCONFIGURED", "Embedding slot has no model name"
            )
        async with sessions() as session:
            await _check_embedding_model(
                session, embedding.model_name, exclude_chunk_id
            )
        vectors = await embedding.client.aembed_documents(texts)
        if len(vectors) != len(texts):
            raise ValueError("Embedding count does not match the supplied chunks")
        for vector in vectors:
            validate_embedding_vector(vector)
    except AuthError:
        raise
    except (*EMBEDDING_ERRORS, HTTPException, TypeError) as exc:
        raise AuthError(
            502, "KB_EMBEDDING_FAILED", "Embedding generation failed"
        ) from exc
    return embedding, vectors


async def _lock_embedding_write(
    session: AsyncSession,
    hub: ModelHub,
    embedding: ResolvedEmbedding,
    *,
    exclude_chunk_id: UUID | None = None,
) -> None:
    # Serialize the model check and write with the parser's chunk replacement.
    await lock_graph_writes(session)
    if isinstance(hub, ModelHub) and embedding.slot is not None:
        await hub.lock_slot(session, "embedding")
        row = await session.scalar(
            select(AiModelSlot).where(AiModelSlot.slot_key == "embedding")
        )
        if row is None or row.slot_type != "embedding" or not row.enabled:
            raise AuthError(
                409, "KB_EMBEDDING_UNCONFIGURED", "Embedding slot is unavailable"
            )
        if hub.embedding_space_fingerprint(
            StoredSlot.model_validate(row)
        ) != hub.embedding_space_fingerprint(embedding.slot):
            raise AuthError(
                409,
                "KB_EMBEDDING_MODEL_MISMATCH",
                "Embedding slot changed during generation; retry the request",
            )
    await _check_embedding_model(session, embedding.model_name, exclude_chunk_id)


def _reembed_conflict() -> AuthError:
    return AuthError(
        409, "KB_CHUNKS_CHANGED", "Chunks changed during embedding; retry the request"
    )


async def _change(session, request, actor, row, kind, action, *, reason=""):
    await session.flush()
    await session.refresh(row)
    await record_knowledge_version(
        session,
        entity_type=kind,
        entity_id=row.id,
        version_no=getattr(row, "version", None),
        snapshot=snapshot(row),
        change_reason=reason,
        changed_by_id=actor.id,
    )
    audit(session, request, actor.id, f"kb.{kind}.{action}", kind, row.id)


def _apply(row, data):
    for name, value in data.model_dump(
        exclude_unset=True, exclude={"change_reason"}
    ).items():
        setattr(row, name, value)


def _filters(query, *pairs):
    return query.where(
        *(column == value for column, value in pairs if value is not None)
    )


def review_router():
    router = APIRouter(prefix="/api/v1/kb", tags=["kb"])

    @router.get(
        "/documents/{doc_id}",
        operation_id="getKbDocumentDetail",
        response_model=KbDocumentDetail,
    )
    async def detail(doc_id: UUID, session: Session, actor: Reader):
        row = await _get(session, KbDocument, doc_id, "document")
        triples = select(KbTriple.id).where(KbTriple.document_id == doc_id)
        counts = (
            await session.execute(
                select(
                    select(func.count())
                    .select_from(KbDocumentChunk)
                    .where(KbDocumentChunk.document_id == doc_id)
                    .scalar_subquery(),
                    select(func.count())
                    .select_from(triples.subquery())
                    .scalar_subquery(),
                    select(func.count())
                    .select_from(KbConflict)
                    .where(
                        KbConflict.resolution_status == "open",
                        or_(
                            KbConflict.triple_a_id.in_(triples),
                            KbConflict.triple_b_id.in_(triples),
                        ),
                    )
                    .scalar_subquery(),
                )
            )
        ).one()
        return KbDocumentDetail(
            **KbDocumentInfo.model_validate(row).model_dump(),
            chunk_count=counts[0],
            triple_count=counts[1],
            open_conflict_count=counts[2],
        )

    @router.get(
        "/documents/{doc_id}/chunks",
        operation_id="listKbDocumentChunks",
        response_model=Page[KbDocumentChunkInfo],
    )
    async def chunks(
        doc_id: UUID,
        session: Session,
        paging: Paging,
        actor: Reader,
        content_type: str | None = None,
        page_no: int | None = None,
    ):
        await _get(session, KbDocument, doc_id, "document")
        query = _filters(
            select(KbDocumentChunk),
            (KbDocumentChunk.document_id, doc_id),
            (KbDocumentChunk.content_type, content_type),
            (KbDocumentChunk.page_no, page_no),
        )
        return await paging.fetch(
            session, query.order_by(KbDocumentChunk.chunk_index), KbDocumentChunk
        )

    @router.get(
        "/embedding-space",
        operation_id="getKbEmbeddingSpace",
        response_model=KbEmbeddingSpaceSummary,
    )
    async def embedding_space(session: Session, actor: Reader):
        model = case(
            (KbDocumentChunk.embedding.is_not(None), KbDocumentChunk.embedding_model)
        )
        counts = dict(
            (await session.execute(select(model, func.count()).group_by(model))).all()
        )
        missing_count = counts.pop(None, 0)
        return KbEmbeddingSpaceSummary(
            embedding_model_counts=counts, missing_count=missing_count
        )

    @router.get(
        "/chunks/{chunk_id}/figure-url",
        operation_id="getKbChunkFigureUrl",
        response_model=PresignedUrl,
    )
    async def figure(chunk_id: UUID, session: Session, request: Request, actor: Reader):
        row = await _get(session, KbDocumentChunk, chunk_id, "chunk")
        storage = request.app.state.storage
        if not row.figure_oss_key or not await storage.exists(row.figure_oss_key):
            raise AuthError(404, "KB_FIGURE_NOT_FOUND", "Chunk has no stored figure")
        return storage.presign_get(
            row.figure_oss_key, download_filename=PurePosixPath(row.figure_oss_key).name
        )

    @router.get(
        "/triples", operation_id="listKbTriples", response_model=Page[KbTripleInfo]
    )
    async def triples(
        session: Session,
        paging: Paging,
        actor: Reader,
        document_id: UUID | None = None,
        review_status: str | None = None,
        predicate: str | None = None,
        q: str | None = None,
    ):
        query = _filters(
            select(KbTriple),
            (KbTriple.document_id, document_id),
            (KbTriple.review_status, review_status),
            (KbTriple.predicate, predicate),
        )
        if q:
            query = query.where(
                or_(
                    KbTriple.subject_name.icontains(q, autoescape=True),
                    KbTriple.object_name.icontains(q, autoescape=True),
                )
            )
        return await paging.fetch(session, query, KbTriple)

    @router.get(
        "/glossary",
        operation_id="listKbGlossaryTerms",
        response_model=Page[KbGlossaryTermInfo],
    )
    async def terms(
        session: Session,
        paging: Paging,
        actor: Reader,
        category: str | None = None,
        q: str | None = None,
    ):
        query = _filters(select(KbGlossaryTerm), (KbGlossaryTerm.category, category))
        if q:
            query = query.where(
                or_(
                    KbGlossaryTerm.canonical_name.icontains(q, autoescape=True),
                    cast(KbGlossaryTerm.aliases, String).icontains(q, autoescape=True),
                )
            )
        return await paging.fetch(session, query, KbGlossaryTerm)

    @router.get(
        "/conflicts",
        operation_id="listKbConflicts",
        response_model=Page[KbConflictInfo],
    )
    async def conflicts(
        session: Session,
        paging: Paging,
        actor: Reader,
        resolution_status: str | None = None,
        metric_key: str | None = None,
    ):
        query = _filters(
            select(KbConflict),
            (KbConflict.resolution_status, resolution_status),
            (KbConflict.metric_key, metric_key),
        )
        return await paging.fetch(session, query, KbConflict)

    @router.get(
        "/versions",
        operation_id="listKbKnowledgeVersions",
        response_model=Page[KbKnowledgeVersionInfo],
    )
    async def versions(
        session: Session,
        paging: Paging,
        actor: Reader,
        entity_type: str | None = None,
        entity_id: UUID | None = None,
    ):
        query = _filters(
            select(KbKnowledgeVersion),
            (KbKnowledgeVersion.entity_type, entity_type),
            (KbKnowledgeVersion.entity_id, entity_id),
        )
        return await paging.fetch(
            session,
            query.order_by(KbKnowledgeVersion.version_no.desc()),
            KbKnowledgeVersion,
        )

    @router.post(
        "/documents/{doc_id}/parse",
        operation_id="triggerKbDocumentParse",
        status_code=202,
        response_model=ParseDispatchResponse,
    )
    async def trigger(doc_id: UUID, request: Request, actor: Editor):
        sessions = request.app.state.db.session_factory
        async with sessions.begin() as session:
            row = await _get(session, KbDocument, doc_id, "document", lock=True)
            if row.parse_status == "parsing":
                raise AuthError(409, "KB_DOCUMENT_PARSING", "Document is being parsed")
            row.parse_status = "pending"
            audit(session, request, actor.id, "kb.document.parse", "document", doc_id)
        try:
            dispatcher: TaskDispatcher = request.app.state.task_dispatcher
            task_id = await dispatcher.enqueue_parse(doc_id)
        except Exception as exc:
            raise AuthError(
                503, "KB_PARSE_DISPATCH_FAILED", "Task dispatch failed"
            ) from exc
        return ParseDispatchResponse(document_id=doc_id, celery_task_id=task_id)

    @router.patch(
        "/documents/{doc_id}/review",
        operation_id="reviewKbDocument",
        response_model=KbDocumentInfo,
    )
    async def review_document(
        doc_id: UUID,
        data: ReviewDocument,
        session: Session,
        request: Request,
        actor: Editor,
    ):
        row = await _get(session, KbDocument, doc_id, "document", lock=True)
        row.review_status = data.review_status
        row.version += 1
        await _change(
            session,
            request,
            actor,
            row,
            "document",
            "review",
            reason=data.change_reason,
        )
        return row

    @router.patch(
        "/chunks/{chunk_id}",
        operation_id="updateKbChunk",
        response_model=KbDocumentChunkInfo,
    )
    async def update_chunk(
        chunk_id: UUID,
        data: UpdateKbChunk,
        session: Session,
        request: Request,
        actor: Editor,
    ):
        row = await _lock_child(session, KbDocumentChunk, chunk_id, "chunk")
        old_text = row.content
        _apply(row, data)
        if row.content != old_text:
            row.embedding = None
            row.embedding_model = ""
        row.version += 1
        await _change(
            session, request, actor, row, "chunk", "update", reason=data.change_reason
        )
        return row

    @router.post(
        "/chunks/{chunk_id}/reembed",
        operation_id="reembedKbChunk",
        response_model=KbDocumentChunkInfo,
    )
    async def reembed_chunk(chunk_id: UUID, request: Request, actor: Editor):
        sessions = request.app.state.db.session_factory
        hub: ModelHub = request.app.state.model_hub
        async with sessions.begin() as session:
            doc_id = await session.scalar(
                select(KbDocumentChunk.document_id).where(
                    KbDocumentChunk.id == chunk_id
                )
            )
            if doc_id is None:
                raise AuthError(404, "KB_CHUNK_NOT_FOUND", "Chunk not found")
            await _lock_reembed_document(session, doc_id)
            row = await _get(session, KbDocumentChunk, chunk_id, "chunk", lock=True)
            content, version = row.content, row.version
            if not content.strip():
                raise AuthError(422, "KB_CHUNK_CONTENT_EMPTY", "Chunk content is empty")

        embedding, vectors = await _reembed_vectors(
            hub, sessions, [content], exclude_chunk_id=chunk_id
        )
        async with sessions.begin() as session:
            await _lock_reembed_document(session, doc_id)
            row = await session.get(KbDocumentChunk, chunk_id, with_for_update=True)
            if row is None or (row.content, row.version) != (content, version):
                raise _reembed_conflict()
            await _lock_embedding_write(
                session, hub, embedding, exclude_chunk_id=chunk_id
            )
            row.embedding = vectors[0]
            row.embedding_model = embedding.model_name
            row.version += 1
            await _change(session, request, actor, row, "chunk", "reembed")
            return KbDocumentChunkInfo.model_validate(row)

    @router.post(
        "/documents/{doc_id}/reembed",
        operation_id="reembedKbDocument",
        response_model=ReembedDocumentResponse,
    )
    async def reembed_document(doc_id: UUID, request: Request, actor: Editor):
        sessions = request.app.state.db.session_factory
        hub: ModelHub = request.app.state.model_hub
        async with sessions.begin() as session:
            await _lock_reembed_document(session, doc_id)
            rows = (await session.scalars(_missing_chunks(doc_id))).all()
            source = [(row.id, row.version, row.content) for row in rows]
            texts = [content for _, _, content in source if content.strip()]
            skipped = len(source) - len(texts)
            if not texts:
                models = (
                    await session.scalars(
                        select(KbDocumentChunk.embedding_model)
                        .where(
                            KbDocumentChunk.document_id == doc_id,
                            KbDocumentChunk.embedding.is_not(None),
                            KbDocumentChunk.embedding_model != "",
                        )
                        .distinct()
                        .limit(2)
                    )
                ).all()
                return ReembedDocumentResponse(
                    document_id=doc_id,
                    embedded_count=0,
                    skipped_empty_count=skipped,
                    embedding_model=models[0] if len(models) == 1 else "",
                )

        embedding, vectors = await _reembed_vectors(hub, sessions, texts)
        async with sessions.begin() as session:
            await _lock_reembed_document(session, doc_id)
            rows = (
                await session.scalars(_missing_chunks(doc_id).with_for_update())
            ).all()
            if [(row.id, row.version, row.content) for row in rows] != source:
                raise _reembed_conflict()
            await _lock_embedding_write(session, hub, embedding)
            for row, vector in zip(
                (row for row in rows if row.content.strip()), vectors, strict=True
            ):
                row.embedding = vector
                row.embedding_model = embedding.model_name
                row.version += 1
            audit(
                session,
                request,
                actor.id,
                "kb.document.reembed",
                "document",
                doc_id,
                embedded_count=len(vectors),
                skipped_empty_count=skipped,
                embedding_model=embedding.model_name,
            )
        return ReembedDocumentResponse(
            document_id=doc_id,
            embedded_count=len(vectors),
            skipped_empty_count=skipped,
            embedding_model=embedding.model_name,
        )

    @router.post(
        "/triples",
        operation_id="createKbTriple",
        status_code=201,
        response_model=KbTripleInfo,
    )
    async def create_triple(
        data: CreateKbTriple, session: Session, request: Request, actor: Editor
    ):
        await _get(session, KbDocument, data.document_id, "document", lock=True)
        values = data.model_dump()
        if data.chunk_id is not None:
            chunk = await _get(session, KbDocumentChunk, data.chunk_id, "chunk")
            if chunk.document_id != data.document_id:
                raise AuthError(
                    422,
                    "KB_CHUNK_DOCUMENT_MISMATCH",
                    "Chunk belongs to another document",
                )
            values.update(page_no=chunk.page_no, bbox=chunk.bbox)
        row = KbTriple(**values, review_status="pending")
        session.add(row)
        await sync_triple(session, row, await load_glossary_normalizer(session))
        await _change(session, request, actor, row, "triple", "create")
        return row

    @router.patch(
        "/triples/{triple_id}",
        operation_id="reviewKbTriple",
        response_model=KbTripleInfo,
    )
    async def review_triple(
        triple_id: UUID,
        data: ReviewTriple,
        session: Session,
        request: Request,
        actor: Editor,
    ):
        row = await _lock_child(session, KbTriple, triple_id, "triple")
        edge = row.age_edge_id
        before = (
            row.subject_name,
            row.subject_type,
            row.predicate,
            row.object_name,
            row.object_type,
        )
        _apply(row, data)
        row.version += 1
        row.reviewed_by_id = actor.id
        normalizer = await load_glossary_normalizer(session)
        row.subject_name = normalizer.normalize_term(row.subject_name)
        row.object_name = normalizer.normalize_term(row.object_name)
        after = (
            row.subject_name,
            row.subject_type,
            row.predicate,
            row.object_name,
            row.object_type,
        )
        if row.review_status == "approved":
            await sync_triple(session, row, normalizer)
        elif row.review_status == "rejected" or before != after:
            row.age_edge_id = None
            await clear_open_conflicts(session, row.id)
        await _change(
            session, request, actor, row, "triple", "review", reason=data.change_reason
        )
        if edge and edge != row.age_edge_id:
            await remove_unused_edges(session, {edge})
        return row

    @router.post(
        "/glossary",
        operation_id="createKbGlossaryTerm",
        status_code=201,
        response_model=KbGlossaryTermInfo,
    )
    async def create_term(
        data: CreateKbGlossaryTerm, session: Session, request: Request, actor: Editor
    ):
        row = await session.scalar(
            insert(KbGlossaryTerm)
            .values(**data.model_dump(), updated_by_id=actor.id)
            .on_conflict_do_nothing(index_elements=[KbGlossaryTerm.canonical_name])
            .returning(KbGlossaryTerm)
        )
        if row is None:
            raise AuthError(
                409, "KB_GLOSSARY_TERM_EXISTS", "Glossary term already exists"
            )
        await _change(session, request, actor, row, "glossary", "create")
        return row

    @router.patch(
        "/glossary/{term_id}",
        operation_id="updateKbGlossaryTerm",
        response_model=KbGlossaryTermInfo,
    )
    async def update_term(
        term_id: UUID,
        data: UpdateKbGlossaryTerm,
        session: Session,
        request: Request,
        actor: Editor,
    ):
        row = await _get(session, KbGlossaryTerm, term_id, "glossary", lock=True)
        try:
            async with session.begin_nested():
                _apply(row, data)
                row.updated_by_id = actor.id
                await session.flush()
        except IntegrityError as exc:
            if getattr(exc.orig, "sqlstate", None) != "23505":
                raise
            raise AuthError(
                409, "KB_GLOSSARY_TERM_EXISTS", "Glossary term already exists"
            ) from exc
        await _change(
            session,
            request,
            actor,
            row,
            "glossary",
            "update",
            reason=data.change_reason,
        )
        return row

    @router.delete(
        "/glossary/{term_id}", operation_id="deleteKbGlossaryTerm", status_code=204
    )
    async def delete_term(
        term_id: UUID, session: Session, request: Request, actor: Editor
    ):
        row = await _get(session, KbGlossaryTerm, term_id, "glossary", lock=True)
        await _change(
            session,
            request,
            actor,
            row,
            "glossary",
            "delete",
            reason="Deleted glossary term",
        )
        await session.delete(row)

    @router.post(
        "/conflicts/{conflict_id}/resolve",
        operation_id="resolveKbConflict",
        response_model=KbConflictInfo,
    )
    async def resolve(
        conflict_id: UUID,
        data: ResolveKbConflict,
        session: Session,
        request: Request,
        actor: Editor,
    ):
        row = await _get(session, KbConflict, conflict_id, "conflict", lock=True)
        row.resolution_status = data.resolution_status
        row.resolution_note = data.resolution_note
        row.resolved_by_id = actor.id
        row.resolved_at = datetime.now(UTC)
        audit(session, request, actor.id, "kb.conflict.resolve", "conflict", row.id)
        return row

    return router
