from base64 import b64encode
from datetime import datetime, timedelta
from hashlib import sha256
from typing import Annotated, Any, Literal, Self, cast
from uuid import UUID, uuid4

import jwt
import structlog
from fastapi import APIRouter, BackgroundTasks, Depends, Header, Request
from pydantic import Field, StringConstraints, model_validator
from redis.asyncio import Redis
from redis.exceptions import RedisError
from shared_py.auth.accounts import audit, audit_entry
from shared_py.auth.dependencies import (
    PrincipalContext,
    Session,
    require_workspace_roles,
)
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError, auth_error_response
from shared_py.config import CollabSettings
from shared_py.db.session import rls_session_scope
from shared_py.schemas.docx import (
    DocOp,
    DocxApplyOpsRequest,
    DocxExportRequest,
    DocxInspectRequest,
    DocxInspectResponse,
)
from shared_py.schemas.stream import ReviewCategory
from shared_py.storage import (
    LocalObjectStorage,
    ObjectStorage,
    PresignedUrl,
    StorageError,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .conversion import (
    CONTENT_TYPES,
    EXTENSIONS,
    MAX_BASE64_LENGTH,
    MAX_DOCUMENT_BYTES,
    DocumentFormat,
    check_document_size,
    convert_document,
    decode_docx,
)
from .leases import (
    AcquireDocumentLease,
    DocumentLease,
    DocumentLeaseStatus,
    GrantedDocumentLease,
    acquire_agent_lease,
    acquire_document_lease,
    assert_document_lease,
    clear_document_lease,
    get_document_lease,
    release_document_lease,
    require_document_editor,
)
from .memory import Markdown, MemoryService
from .models import Document
from .sidecar_client import SidecarClient

type DocumentKind = Literal["document", "template"]
type DocumentStatus = Literal["draft", "active", "archived"]
type Title = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        min_length=1,
        max_length=255,
        pattern=r"^[^\x00-\x1f\x7f]+$",
    ),
]
type LeaseTokenHeader = Annotated[UUID | None, Header(alias="X-Document-Lease-Token")]
Member = Annotated[PrincipalContext, Depends(require_workspace_roles())]
Editor = Annotated[
    PrincipalContext, Depends(require_workspace_roles("ws_owner", "ws_editor"))
]

router = APIRouter(prefix="/api/v1/documents", tags=["documents"])
log = structlog.get_logger(__name__)
UPLOAD_AUDIENCE = "collab-document-upload"


class DocumentInfo(Schema):
    id: UUID
    workspace_id: UUID
    title: str
    doc_kind: DocumentKind
    format: DocumentFormat
    storage_key: str | None
    content_sha256: str | None
    size_bytes: int
    version: int
    status: DocumentStatus
    created_by_id: UUID
    updated_by_id: UUID
    created_at: datetime
    updated_at: datetime


class DocumentDetail(DocumentInfo):
    lease: DocumentLease | None


class NewDocument(Schema):
    title: Title
    doc_kind: DocumentKind = "document"


class CreateDocument(NewDocument):
    template_id: UUID | None = None
    defer_upload: bool = False

    @model_validator(mode="after")
    def check_source(self) -> Self:
        if self.template_id is not None and self.defer_upload:
            raise ValueError("Choose either template_id or defer_upload")
        return self


class UpdateDocument(Schema):
    title: Title | None = None
    status: DocumentStatus | None = None


class DocumentUploadUrl(PresignedUrl):
    upload_token: str = Field(
        description="Send this token to upload-complete after PUT succeeds."
    )


class CompleteDocumentUpload(Schema):
    upload_token: str = Field(min_length=1, max_length=2048)


class TextSource(Schema):
    kind: Literal["text"]
    format: Literal["markdown", "latex"]
    text: str = Field(max_length=MAX_DOCUMENT_BYTES)


class DocxSource(Schema):
    kind: Literal["docx"]
    docx_base64: str = Field(min_length=1, max_length=MAX_BASE64_LENGTH)


class StoredSource(Schema):
    kind: Literal["stored"]
    document_id: UUID


class ConvertDocument(Schema):
    source: Annotated[
        TextSource | DocxSource | StoredSource, Field(discriminator="kind")
    ]
    target_format: DocumentFormat
    save_as: NewDocument | None = None


class ExportDocument(Schema):
    target_format: DocumentFormat = "docx"


class ConvertedContent(Schema):
    format: DocumentFormat
    text: str | None = None
    docx_base64: str | None = None
    document: DocumentInfo | None = None


class DocumentConflict(Schema):
    code: str
    detail: str


CONFLICT: dict[int | str, dict[str, Any]] = {409: {"model": DocumentConflict}}


async def storage_error_response(request: Request, exc: Exception):
    assert isinstance(exc, StorageError)
    return await auth_error_response(
        request, AuthError(exc.status_code, exc.code.upper(), exc.message)
    )


def _workspace(actor: PrincipalContext) -> UUID:
    assert actor.workspace_id is not None  # require_workspace_roles supplies this.
    return actor.workspace_id


def _settings(request: Request) -> CollabSettings:
    return request.app.state.settings


def _storage(request: Request) -> ObjectStorage:
    return request.app.state.storage


async def _document(
    session: AsyncSession, actor: PrincipalContext, doc_id: UUID, *, lock: bool = False
) -> Document:
    query = select(Document).where(
        Document.workspace_id == _workspace(actor), Document.id == doc_id
    )
    if lock:
        query = query.with_for_update()
    result = await session.scalar(query)
    if result is None:
        raise AuthError(404, "DOCUMENT_NOT_FOUND", "Document not found")
    return result


def _content_key(document: Document) -> str:
    if document.storage_key is None:
        raise AuthError(
            404, "DOCUMENT_CONTENT_NOT_FOUND", "Document has no uploaded content"
        )
    return document.storage_key


def _docx_key(document: Document) -> str:
    if document.format != "docx":
        raise AuthError(422, "DOCX_REQUIRED", "This operation requires a DOCX document")
    return _content_key(document)


def _object_prefix(document: Document) -> str:
    return f"collab/{document.workspace_id}/documents/{document.id}"


def _version_key(document: Document, *, upload_id: UUID | None = None) -> str:
    extension = EXTENSIONS[cast(DocumentFormat, document.format)]
    prefix = f"{_object_prefix(document)}/versions"
    if upload_id is not None:
        prefix += f"/{upload_id}"
    return f"{prefix}/{uuid4()}.{extension}"


def _staging_key(document: Document, upload_id: UUID) -> str:
    return f"{_object_prefix(document)}/uploads/{upload_id}"


def _presign_ttl(request: Request) -> int:
    return min(_settings(request).storage_presign_expire_seconds, 300)


async def _cleanup_objects(storage: ObjectStorage, *keys: str | None) -> None:
    for key in keys:
        if key:
            try:
                await storage.delete(key)
            except (StorageError, OSError):
                log.warning(
                    "Document object cleanup failed", object_key=key, exc_info=True
                )


async def _cleanup_lease(redis: Redis, workspace_id: UUID, doc_id: UUID) -> None:
    try:
        await clear_document_lease(redis, workspace_id, doc_id)
    except RedisError:
        log.warning(
            "Document lease cleanup failed", document_id=str(doc_id), exc_info=True
        )


async def _store_version(
    session: AsyncSession,
    storage: ObjectStorage,
    document: Document,
    key: str,
    data: bytes,
    actor: PrincipalContext,
) -> None:
    check_document_size(len(data))
    try:
        meta = await storage.put_bytes(
            key, data, content_type=CONTENT_TYPES[cast(DocumentFormat, document.format)]
        )
        document.storage_key = meta.key
        document.content_sha256 = meta.sha256
        document.size_bytes = meta.size_bytes
        document.version += 1
        document.applied_op_ids = []
        document.updated_by_id = actor.user_id
        await session.flush()
    except Exception:
        await _cleanup_objects(storage, key)
        raise


async def _create_record(
    request: Request,
    session: AsyncSession,
    actor: PrincipalContext,
    data: NewDocument,
    file_format: DocumentFormat,
    content: bytes | None,
) -> DocumentInfo:
    document = Document(
        id=uuid4(),
        workspace_id=_workspace(actor),
        title=data.title,
        doc_kind=data.doc_kind,
        format=file_format,
        version=0,
        size_bytes=0,
        created_by_id=actor.user_id,
        updated_by_id=actor.user_id,
    )
    session.add(document)
    audit(
        session,
        request,
        actor.user_id,
        "document.create",
        "document",
        document.id,
        document.workspace_id,
    )
    if content is None:
        await session.flush()
    else:
        await _store_version(
            session,
            _storage(request),
            document,
            _version_key(document),
            content,
            actor,
        )
    await session.refresh(document)
    return DocumentInfo.model_validate(document)


async def _convert(
    request: Request, data: bytes, source: DocumentFormat, target: DocumentFormat
) -> bytes:
    return await convert_document(
        data,
        source,
        target,
        timeout=_settings(request).document_conversion_timeout_seconds,
    )


def _converted(
    data: bytes, file_format: DocumentFormat, document: DocumentInfo | None = None
) -> ConvertedContent:
    if file_format == "docx":
        return ConvertedContent(
            format=file_format,
            docx_base64=b64encode(data).decode("ascii"),
            document=document,
        )
    return ConvertedContent(
        format=file_format, text=data.decode("utf-8"), document=document
    )


@router.get("", operation_id="listDocuments", response_model=list[DocumentInfo])
async def list_documents(
    session: Session,
    actor: Member,
    doc_kind: DocumentKind | None = None,
    status: DocumentStatus | None = None,
):
    query = select(Document).where(Document.workspace_id == _workspace(actor))
    if doc_kind is not None:
        query = query.where(Document.doc_kind == doc_kind)
    if status is not None:
        query = query.where(Document.status == status)
    return (
        await session.scalars(query.order_by(Document.updated_at.desc(), Document.id))
    ).all()


@router.post("", operation_id="createDocument", status_code=201)
async def create_document(
    data: CreateDocument, request: Request, session: Session, actor: Editor
) -> DocumentInfo:
    content = None
    if data.template_id is not None:
        template = await _document(session, actor, data.template_id)
        if template.doc_kind != "template":
            raise AuthError(
                422,
                "DOCUMENT_TEMPLATE_REQUIRED",
                "The source must be a document template",
            )
        content = await _storage(request).get_bytes(_docx_key(template))
    elif not data.defer_upload:
        content = await _convert(request, b"", "markdown", "docx")
    return await _create_record(request, session, actor, data, "docx", content)


@router.post("/convert", operation_id="convertDocumentContent")
async def convert_content(
    data: ConvertDocument, request: Request, session: Session, actor: Member
) -> ConvertedContent:
    if data.save_as is not None:
        require_document_editor(actor)
    match data.source:
        case StoredSource(document_id=doc_id):
            source = await _document(session, actor, doc_id)
            content = await _storage(request).get_bytes(_content_key(source))
            source_format = cast(DocumentFormat, source.format)
        case DocxSource(docx_base64=encoded):
            content, source_format = decode_docx(encoded), "docx"
        case TextSource(text=text, format=file_format):
            content, source_format = text.encode("utf-8"), file_format
    output = await _convert(request, content, source_format, data.target_format)
    saved = None
    if data.save_as is not None:
        saved = await _create_record(
            request, session, actor, data.save_as, data.target_format, output
        )
    return _converted(output, data.target_format, saved)


@router.get("/{doc_id}", operation_id="getDocument")
async def get_document(
    doc_id: UUID, request: Request, session: Session, actor: Member
) -> DocumentDetail:
    document = await _document(session, actor, doc_id)
    lease = await get_document_lease(
        request.app.state.redis, document.workspace_id, doc_id
    )
    return DocumentDetail(
        **DocumentInfo.model_validate(document).model_dump(), lease=lease
    )


@router.patch("/{doc_id}", operation_id="updateDocument")
async def update_document(
    doc_id: UUID,
    data: UpdateDocument,
    request: Request,
    session: Session,
    actor: Editor,
) -> DocumentInfo:
    document = await _document(session, actor, doc_id, lock=True)
    if data.title is not None:
        document.title = data.title
    if data.status is not None:
        document.status = data.status
    if session.is_modified(document):
        document.updated_by_id = actor.user_id
        audit(
            session,
            request,
            actor.user_id,
            "document.update",
            "document",
            doc_id,
            document.workspace_id,
        )
        await session.flush()
        await session.refresh(document)
    return DocumentInfo.model_validate(document)


@router.delete("/{doc_id}", operation_id="deleteDocument", status_code=204)
async def delete_document(
    doc_id: UUID,
    request: Request,
    background: BackgroundTasks,
    session: Session,
    actor: Editor,
) -> None:
    document = await _document(session, actor, doc_id, lock=True)
    await session.delete(document)
    audit(
        session,
        request,
        actor.user_id,
        "document.delete",
        "document",
        doc_id,
        document.workspace_id,
    )
    # Function-scoped database sessions commit before response background tasks run.
    background.add_task(_cleanup_objects, _storage(request), document.storage_key)
    background.add_task(
        _cleanup_lease, request.app.state.redis, document.workspace_id, doc_id
    )


@router.post(
    "/{doc_id}/upload-url", operation_id="presignDocumentUpload", responses=CONFLICT
)
async def presign_upload(
    doc_id: UUID,
    request: Request,
    session: Session,
    actor: Editor,
    lease_token: LeaseTokenHeader = None,
) -> DocumentUploadUrl:
    document = await _document(session, actor, doc_id, lock=True)
    await assert_document_lease(
        request.app.state.redis, actor, doc_id, lease_token, allow_unleased=True
    )
    storage = _storage(request)
    upload_id = uuid4()
    url = storage.presign_put(
        _staging_key(document, upload_id),
        expires_in=_presign_ttl(request),
        content_type=CONTENT_TYPES[cast(DocumentFormat, document.format)],
        max_size_bytes=MAX_DOCUMENT_BYTES
        if isinstance(storage, LocalObjectStorage)
        else None,
    )
    token = jwt.encode(
        {
            "aud": UPLOAD_AUDIENCE,
            "sub": str(actor.user_id),
            "ws": str(document.workspace_id),
            "doc": str(doc_id),
            "jti": str(upload_id),
            "version": document.version,
            "exp": url.expires_at + timedelta(seconds=300),
        },
        _settings(request).jwt_secret_key,
        algorithm="HS256",
    )
    return DocumentUploadUrl(**url.model_dump(), upload_token=token)


@router.post(
    "/{doc_id}/upload-complete",
    operation_id="completeDocumentUpload",
    responses=CONFLICT,
)
async def complete_upload(
    doc_id: UUID,
    data: CompleteDocumentUpload,
    request: Request,
    background: BackgroundTasks,
    session: Session,
    actor: Editor,
    lease_token: LeaseTokenHeader = None,
) -> DocumentInfo:
    document = await _document(session, actor, doc_id, lock=True)
    try:
        claims = jwt.decode(
            data.upload_token,
            _settings(request).jwt_secret_key,
            algorithms=["HS256"],
            audience=UPLOAD_AUDIENCE,
            subject=str(actor.user_id),
            options={"require": ["exp", "sub", "jti"]},
        )
    except jwt.InvalidTokenError as exc:
        raise AuthError(
            400, "INVALID_DOCUMENT_UPLOAD", "Invalid or expired upload token"
        ) from exc
    if claims["doc"] != str(doc_id) or claims["ws"] != str(document.workspace_id):
        raise AuthError(
            400, "INVALID_DOCUMENT_UPLOAD", "Upload token does not match the document"
        )
    upload_id = UUID(claims["jti"])
    upload_version_prefix = f"{_object_prefix(document)}/versions/{upload_id}/"
    if document.storage_key and document.storage_key.startswith(upload_version_prefix):
        return DocumentInfo.model_validate(document)
    if document.version != claims["version"]:
        raise AuthError(
            409,
            "DOCUMENT_VERSION_CONFLICT",
            "The document changed after upload was authorized",
        )
    await assert_document_lease(
        request.app.state.redis, actor, doc_id, lease_token, allow_unleased=True
    )
    storage = _storage(request)
    stage = _staging_key(document, upload_id)
    meta = await storage.head(stage)
    if meta is None:
        raise AuthError(
            409,
            "DOCUMENT_UPLOAD_MISSING",
            "Upload the document before completing the upload",
        )
    check_document_size(meta.size_bytes)
    content = await storage.get_bytes(stage)
    check_document_size(len(content))
    if len(content) != meta.size_bytes or sha256(content).hexdigest() != meta.sha256:
        raise AuthError(
            409,
            "DOCUMENT_UPLOAD_CHANGED",
            "The uploaded object changed during verification",
        )
    old_key = document.storage_key
    audit(
        session,
        request,
        actor.user_id,
        "document.upload.complete",
        "document",
        doc_id,
        document.workspace_id,
        version=document.version + 1,
    )
    # Each attempt uses a fresh object key so rollback cleanup cannot delete a retry's content.
    await _store_version(
        session,
        storage,
        document,
        _version_key(document, upload_id=upload_id),
        content,
        actor,
    )
    await session.refresh(document)
    background.add_task(_cleanup_objects, storage, stage, old_key)
    return DocumentInfo.model_validate(document)


@router.get("/{doc_id}/download-url", operation_id="presignDocumentDownload")
async def presign_download(
    doc_id: UUID, request: Request, session: Session, actor: Member
) -> PresignedUrl:
    document = await _document(session, actor, doc_id)
    file_format = cast(DocumentFormat, document.format)
    extension = "." + EXTENSIONS[file_format]
    filename = (
        document.title
        if document.title.lower().endswith(extension)
        else document.title + extension
    )
    return _storage(request).presign_get(
        _content_key(document),
        expires_in=_presign_ttl(request),
        download_filename=filename,
        content_type=CONTENT_TYPES[file_format],
    )


@router.get("/{doc_id}/inspect", operation_id="inspectDocument")
async def inspect_document(
    doc_id: UUID, request: Request, session: Session, actor: Member
) -> DocxInspectResponse:
    document = await _document(session, actor, doc_id)
    sidecar: SidecarClient = request.app.state.sidecar_client
    return await sidecar.inspect(
        DocxInspectRequest(storage_key=_docx_key(document)),
        request_id=request.headers.get("X-Request-ID"),
    )


@router.post("/{doc_id}/export", operation_id="exportDocument")
async def export_document(
    doc_id: UUID,
    data: ExportDocument,
    request: Request,
    session: Session,
    actor: Member,
) -> ConvertedContent:
    document = await _document(session, actor, doc_id)
    key = _docx_key(document)
    if data.target_format == "docx":
        sidecar: SidecarClient = request.app.state.sidecar_client
        result = await sidecar.export(
            DocxExportRequest(storage_key=key, return_docx_base64=True),
            request_id=request.headers.get("X-Request-ID"),
        )
        if result.docx_base64 is None:
            raise AuthError(
                502, "DOCX_SIDECAR_ERROR", "Sidecar did not return the normalized DOCX"
            )
        content = decode_docx(result.docx_base64)
    else:
        source = await _storage(request).get_bytes(key)
        content = await _convert(request, source, "docx", data.target_format)
    return _converted(content, data.target_format)


@router.post("/{doc_id}/lease", operation_id="acquireDocumentLease", responses=CONFLICT)
async def acquire_lease(
    doc_id: UUID,
    request: Request,
    session: Session,
    actor: Editor,
    data: AcquireDocumentLease | None = None,
) -> GrantedDocumentLease:
    await _document(session, actor, doc_id, lock=True)
    data = data or AcquireDocumentLease()
    return await acquire_document_lease(
        request.app.state.redis,
        actor,
        doc_id,
        lease_token=data.lease_token,
        ttl_seconds=data.ttl_seconds or _settings(request).document_lease_ttl_seconds,
    )


@router.get("/{doc_id}/lease", operation_id="getDocumentLease")
async def get_lease(
    doc_id: UUID, request: Request, session: Session, actor: Member
) -> DocumentLeaseStatus:
    document = await _document(session, actor, doc_id)
    return DocumentLeaseStatus(
        lease=await get_document_lease(
            request.app.state.redis, document.workspace_id, doc_id
        )
    )


@router.delete(
    "/{doc_id}/lease",
    operation_id="releaseDocumentLease",
    status_code=204,
    responses=CONFLICT,
)
async def release_lease(
    doc_id: UUID,
    request: Request,
    session: Session,
    actor: Editor,
    lease_token: LeaseTokenHeader = None,
    force: bool = False,
) -> None:
    await _document(session, actor, doc_id, lock=True)
    await release_document_lease(
        request.app.state.redis, actor, doc_id, lease_token, force=force
    )


async def commit_agent_ops(
    request: Request,
    actor: PrincipalContext,
    doc_id: UUID,
    ops: list[DocOp],
    *,
    lease_token: UUID | None,
    expected_version: int | None,
    request_id: str,
    traceparent: str | None,
) -> dict[str, Any]:
    require_document_editor(actor)
    redis: Redis = request.app.state.redis
    sessions = request.app.state.db.session_factory
    storage = _storage(request)
    sidecar: SidecarClient = request.app.state.sidecar_client
    agent_token = None
    output_key = None
    old_key = None
    committed = False
    result: dict[str, Any] = {}
    try:
        async with rls_session_scope(sessions, actor.user_id) as session:
            document = await _document(session, actor, doc_id, lock=True)
            source_key = _docx_key(document)
            applied = set(document.applied_op_ids)
            remaining = [op for op in ops if op.op_id not in applied]
            if not remaining:
                return {"version": document.version, "applied_op_ids": []}
            if expected_version is not None and expected_version != document.version:
                raise AuthError(
                    409,
                    "DOCUMENT_VERSION_CONFLICT",
                    "The document changed during drafting",
                )
            if lease_token is None:
                agent_token = (
                    await acquire_agent_lease(redis, actor, doc_id)
                ).lease_token
            token = agent_token or lease_token
            holder = "agent" if agent_token else "user"
            await assert_document_lease(redis, actor, doc_id, token, holder_type=holder)
            output_key = _version_key(document)
            response = await sidecar.apply_ops(
                DocxApplyOpsRequest(
                    storage_key=source_key,
                    output_storage_key=output_key,
                    ops=remaining,
                    author=actor.username,
                    track_changes=True,
                    applied_op_ids=document.applied_op_ids,
                ),
                request_id=request_id,
                traceparent=traceparent,
            )
            if (
                response.storage_key != output_key
                or response.sha256 is None
                or response.size_bytes is None
                or not set(response.applied_op_ids).issubset(
                    {op.op_id for op in remaining}
                )
            ):
                raise AuthError(502, "DOCX_SIDECAR_ERROR", "Unexpected Sidecar output")
            result = {
                "version": document.version,
                "applied_op_ids": response.applied_op_ids,
                "skipped_ops": [
                    op.model_dump(mode="json") for op in response.skipped_ops
                ],
                "added_comments": [
                    comment.model_dump(mode="json")
                    for comment in response.added_comments
                ],
                "reassigned_para_ids": response.reassigned_para_ids,
            }
            if response.applied_op_ids:
                check_document_size(response.size_bytes)
                await assert_document_lease(
                    redis, actor, doc_id, token, holder_type=holder
                )
                document.storage_key = output_key
                document.content_sha256 = response.sha256
                document.size_bytes = response.size_bytes
                document.version += 1
                document.applied_op_ids = list(
                    dict.fromkeys(
                        [
                            *document.applied_op_ids,
                            *response.applied_op_ids,
                        ]
                    )
                )
                document.updated_by_id = actor.user_id
                audit(
                    session,
                    request,
                    actor.user_id,
                    "document.agent.apply_ops",
                    "document",
                    doc_id,
                    document.workspace_id,
                    request_id=request_id,
                    version=document.version,
                    op_ids=response.applied_op_ids,
                )
                result["version"] = document.version
                await session.flush()
                old_key = source_key
        committed = old_key is not None
        return result
    finally:
        try:
            if committed:
                await _cleanup_objects(storage, old_key)
            elif old_key is None:
                # Before flush succeeds the new object cannot be the document's current version.
                await _cleanup_objects(storage, output_key)
        finally:
            if agent_token is not None:
                try:
                    await release_document_lease(
                        redis, actor, doc_id, agent_token, holder_type="agent"
                    )
                except (AuthError, RedisError):
                    log.warning(
                        "Agent lease release failed",
                        document_id=str(doc_id),
                        exc_info=True,
                    )


ReviewTarget = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        min_length=1,
        max_length=255,
        pattern=r"^[^\x00-\x1f\x7f]+$",
    ),
]


class ReviewDecision(Schema):
    decision: Literal["accept", "reject"]
    revision_id: ReviewTarget | None = None
    op_id: ReviewTarget | None = None
    category: ReviewCategory | None = None
    rationale: Markdown | None = None
    preference_note: Markdown | None = None

    @model_validator(mode="after")
    def require_target(self) -> Self:
        if self.revision_id is None and self.op_id is None:
            raise ValueError("Provide a revision_id or op_id")
        return self


@router.post(
    "/{doc_id}/review-decisions", operation_id="recordReviewDecision", status_code=204
)
async def record_review_decision(
    doc_id: UUID,
    data: ReviewDecision,
    request: Request,
    session: Session,
    actor: Editor,
) -> None:
    doc = await _document(session, actor, doc_id)
    record = audit_entry(
        request,
        actor.user_id,
        "document.review.decision",
        "document",
        doc.id,
        doc.workspace_id,
        **data.model_dump(exclude_none=True),
    )
    if data.preference_note or data.category:
        memory: MemoryService = request.app.state.memory
        category = data.category or "drafting"
        note = (
            data.preference_note
            or data.rationale
            or f"{category} review: {data.decision}"
        )
        target = f"revision={data.revision_id!r};op={data.op_id!r}"
        key = sha256(target.encode()).hexdigest()
        await memory.write_preference(
            actor, f"review:{category}:{doc_id}:{key}", note, audit_record=record
        )
    else:
        session.add(record)
