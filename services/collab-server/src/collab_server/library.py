from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field
from shared_py.auth.dependencies import Actor, PrincipalContext
from shared_py.auth.security import AuthError

from .kb_client import (
    DocumentChunkListResult,
    DocumentDetailResult,
    DocumentListResult,
    KBClient,
    LibraryDocType,
    QAResult,
    QueryText,
    RetrieveResult,
)

router = APIRouter(prefix="/api/v1/library", tags=["library"])


class LibraryQuestionRequest(BaseModel):
    query: QueryText
    top_k: int = Field(default=8, ge=1, le=50)


class LibraryRetrieveRequest(LibraryQuestionRequest):
    doc_types: list[LibraryDocType] = Field(default_factory=list)


def library_principal(request: Request, actor: Actor) -> PrincipalContext:
    try:
        workspace_id = UUID(request.headers["X-Workspace-ID"])
    except (KeyError, ValueError):
        workspace_id = None
    return PrincipalContext(actor.id, actor.username, actor.sys_role, workspace_id)


def kb_client(request: Request) -> KBClient:
    return request.app.state.kb_client


LibraryPrincipal = Annotated[PrincipalContext, Depends(library_principal)]
LibraryClient = Annotated[KBClient, Depends(kb_client)]


def request_id(request: Request) -> str:
    return request.headers.get("X-Request-ID") or str(uuid4())


@router.get("/documents", operation_id="listLibraryDocuments")
async def list_documents(
    request: Request,
    principal: LibraryPrincipal,
    client: LibraryClient,
    q: Annotated[str | None, Query(max_length=256)] = None,
    doc_type: LibraryDocType | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> DocumentListResult:
    return await client.list_documents(
        q,
        doc_type,
        page,
        page_size,
        request_id=request_id(request),
        traceparent=request.headers.get("traceparent"),
        principal=principal,
    )


@router.get("/documents/{doc_id}", operation_id="getLibraryDocument")
async def get_document(
    doc_id: UUID, request: Request, principal: LibraryPrincipal, client: LibraryClient
) -> DocumentDetailResult:
    result = await client.get_document(
        doc_id,
        request_id=request_id(request),
        traceparent=request.headers.get("traceparent"),
        principal=principal,
    )
    if result.not_found:
        raise AuthError(404, "LIBRARY_DOCUMENT_NOT_FOUND", "Document not found")
    return result


@router.get("/documents/{doc_id}/chunks", operation_id="listLibraryDocumentChunks")
async def list_document_chunks(
    doc_id: UUID,
    request: Request,
    principal: LibraryPrincipal,
    client: LibraryClient,
    content_type: Annotated[str | None, Query(max_length=32)] = None,
    page_no: Annotated[int | None, Query(ge=1)] = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 20,
) -> DocumentChunkListResult:
    result = await client.list_document_chunks(
        doc_id,
        content_type=content_type,
        page_no=page_no,
        page=page,
        page_size=page_size,
        request_id=request_id(request),
        traceparent=request.headers.get("traceparent"),
        principal=principal,
    )
    if result.not_found:
        raise AuthError(404, "LIBRARY_DOCUMENT_NOT_FOUND", "Document not found")
    return result


@router.post("/retrieve", operation_id="retrieveLibrary")
async def retrieve(
    data: LibraryRetrieveRequest,
    request: Request,
    principal: LibraryPrincipal,
    client: LibraryClient,
) -> RetrieveResult:
    return await client.retrieve(
        data.query,
        data.top_k,
        doc_types=data.doc_types,
        approved_only=True,
        request_id=request_id(request),
        traceparent=request.headers.get("traceparent"),
        principal=principal,
    )


@router.post("/qa", operation_id="askLibraryQuestion")
async def question(
    data: LibraryQuestionRequest,
    request: Request,
    principal: LibraryPrincipal,
    client: LibraryClient,
) -> QAResult:
    return await client.qa(
        data.query,
        data.top_k,
        approved_only=True,
        request_id=request_id(request),
        traceparent=request.headers.get("traceparent"),
        principal=principal,
    )
