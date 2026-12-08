from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from shared_py.auth.admin import Paging
from shared_py.auth.dependencies import Session
from shared_py.auth.schemas import Page
from shared_py.auth.security import AuthError
from sqlalchemy import func, or_, select

from .crawl_routes import DocType, KbDocumentInfo, Reader
from .m2m_auth import require_service_api_key
from .models import KbConflict, KbDocument, KbDocumentChunk, KbTriple
from .rag_qa import answer_kb_question, verify_kb_claims
from .retrieval import hybrid_retrieve
from .retrieval_graph import get_provenance, get_subgraph
from .retrieval_schemas import (
    EdgeLabel,
    GraphProvenanceResponse,
    GraphSubgraphResponse,
    QaRequest,
    QaResponse,
    RetrieveRequest,
    RetrieveResponse,
    VerifyClaimsRequest,
    VerifyClaimsResponse,
    VertexLabel,
)
from .review_schemas import KbDocumentChunkInfo, KbDocumentDetail


async def _require_reader(actor: Reader) -> None:
    pass


def retrieval_routers() -> tuple[APIRouter, APIRouter]:
    internal = APIRouter(
        prefix="/api/v1/kb", tags=["kb"], dependencies=[Depends(_require_reader)]
    )
    external = APIRouter(prefix="/open/v1/kb", tags=["open-kb"])

    @internal.post("/retrieve", operation_id="retrieveKb")
    @external.post(
        "/retrieve",
        operation_id="openRetrieveKb",
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.retrieve"
                )
            )
        ],
    )
    async def retrieve(data: RetrieveRequest, request: Request) -> RetrieveResponse:
        state = request.app.state
        return await hybrid_retrieve(state.db.session_factory, state.model_hub, data)

    @internal.post("/qa", operation_id="askKbQuestion")
    @external.post(
        "/qa",
        operation_id="openAskKbQuestion",
        dependencies=[
            Depends(require_service_api_key("kb:qa", audit_action="open_api.kb.qa"))
        ],
    )
    async def question(data: QaRequest, request: Request) -> QaResponse:
        state = request.app.state
        return await answer_kb_question(state.db.session_factory, state.model_hub, data)

    @internal.post("/verify-claims", operation_id="verifyKbClaims")
    @external.post(
        "/verify-claims",
        operation_id="openVerifyKbClaims",
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:verify", audit_action="open_api.kb.verify_claims"
                )
            )
        ],
    )
    async def verify(
        data: VerifyClaimsRequest, request: Request
    ) -> VerifyClaimsResponse:
        state = request.app.state
        return await verify_kb_claims(state.db.session_factory, state.model_hub, data)

    @internal.get("/graph/subgraph", operation_id="getKbGraphSubgraph")
    async def subgraph(
        session: Session,
        entity_name: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        q: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        entity_types: Annotated[list[VertexLabel] | None, Query()] = None,
        predicates: Annotated[list[EdgeLabel] | None, Query()] = None,
        max_hops: Annotated[int, Query(ge=1, le=3)] = 2,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
    ) -> GraphSubgraphResponse:
        return await get_subgraph(
            session,
            entity_name=entity_name.strip() if entity_name else None,
            q=q.strip() if q else None,
            entity_types=entity_types or (),
            predicates=predicates or (),
            max_hops=max_hops,
            limit=limit,
        )

    @internal.get("/graph/provenance", operation_id="getKbGraphProvenance")
    async def provenance(
        session: Session,
        request: Request,
        entity_name: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        triple_id: UUID | None = None,
    ) -> GraphProvenanceResponse:
        name = entity_name.strip() if entity_name else None
        if not (name or triple_id):
            raise AuthError(
                422,
                "KB_PROVENANCE_SELECTOR_REQUIRED",
                "Provide entity_name or triple_id",
            )
        return await get_provenance(
            session,
            request.app.state.storage,
            entity_name=name or None,
            triple_id=triple_id,
        )

    @external.get(
        "/documents",
        operation_id="openListKbDocuments",
        response_model=Page[KbDocumentInfo],
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.documents.list"
                )
            )
        ],
    )
    async def open_documents(
        session: Session,
        paging: Paging,
        q: Annotated[str | None, Query(max_length=256)] = None,
        doc_type: DocType | None = None,
    ):
        query = select(KbDocument).where(KbDocument.review_status == "approved")
        if doc_type:
            query = query.where(KbDocument.doc_type == doc_type)
        term = q.strip() if q else None
        if term:
            query = query.where(
                or_(
                    KbDocument.title.bool_op("&@")(term),
                    KbDocument.venue.bool_op("&@")(term),
                )
            )
        return await paging.fetch(session, query, KbDocument)

    @external.get(
        "/documents/{doc_id}",
        operation_id="openGetKbDocumentDetail",
        response_model=KbDocumentDetail,
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.documents.detail"
                )
            )
        ],
    )
    async def open_document_detail(doc_id: UUID, session: Session) -> KbDocumentDetail:
        triples = select(KbTriple.id).where(KbTriple.document_id == doc_id)
        result = (
            await session.execute(
                select(
                    KbDocument,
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
                ).where(KbDocument.id == doc_id, KbDocument.review_status == "approved")
            )
        ).one_or_none()
        if result is None:
            raise AuthError(404, "KB_DOCUMENT_NOT_FOUND", "Document not found")
        row, chunk_count, triple_count, open_conflict_count = result
        return KbDocumentDetail(
            **KbDocumentInfo.model_validate(row).model_dump(),
            chunk_count=chunk_count,
            triple_count=triple_count,
            open_conflict_count=open_conflict_count,
        )

    @external.get(
        "/documents/{doc_id}/chunks",
        operation_id="openListKbDocumentChunks",
        response_model=Page[KbDocumentChunkInfo],
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.documents.chunks"
                )
            )
        ],
    )
    async def open_document_chunks(
        doc_id: UUID,
        session: Session,
        paging: Paging,
        content_type: Annotated[str | None, Query(max_length=32)] = None,
        page_no: Annotated[int | None, Query(ge=1)] = None,
    ):
        approved = select(KbDocument.id).where(
            KbDocument.id == doc_id, KbDocument.review_status == "approved"
        )
        if await session.scalar(approved) is None:
            raise AuthError(404, "KB_DOCUMENT_NOT_FOUND", "Document not found")
        query = select(KbDocumentChunk).where(
            KbDocumentChunk.document_id == doc_id, approved.exists()
        )
        if content_type:
            query = query.where(KbDocumentChunk.content_type == content_type)
        if page_no is not None:
            query = query.where(KbDocumentChunk.page_no == page_no)
        return await paging.fetch(
            session, query.order_by(KbDocumentChunk.chunk_index), KbDocumentChunk
        )

    return internal, external
