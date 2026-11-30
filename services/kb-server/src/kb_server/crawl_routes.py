from datetime import UTC, datetime
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from fastapi import APIRouter, Depends, Form, Request, UploadFile
from pydantic import AfterValidator, Field, StringConstraints, model_validator
from shared_py.auth.accounts import audit
from shared_py.auth.admin import Paging
from shared_py.auth.dependencies import Session, require_sys_roles
from shared_py.auth.schemas import Page, Schema
from shared_py.auth.security import AuthError
from shared_py.db.models import User
from shared_py.storage import PresignedUrl
from sqlalchemy import or_, select
from sqlalchemy.dialects.postgresql import insert

from .cron import validate_cron_expr
from .ingestion import TOTAL_LIMIT, extract_upload_candidates, ingest_candidates
from .models import KbCrawlRun, KbDocument, KbSource
from .service_keys import Admin
from .task_dispatcher import TaskDispatcher

Editor = Annotated[User, Depends(require_sys_roles("kb_admin", "kb_editor"))]
Reader = Annotated[
    User, Depends(require_sys_roles("kb_admin", "kb_editor", "kb_viewer"))
]
type SourceType = Literal[
    "openalex", "arxiv", "crossref", "aminer", "crawlee", "batch_upload"
]
type DocType = Literal[
    "paper", "datasheet", "manual", "book", "report", "standard", "other"
]
Cron = Annotated[str, Field(max_length=64), AfterValidator(validate_cron_expr)]
Rate = Annotated[int, Field(ge=1, le=6000)]
BaseUrl = Annotated[str, Field(max_length=512)]


class CreateKbSource(Schema):
    name: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
    ]
    source_type: SourceType
    base_url: BaseUrl = ""
    config: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True
    cron_expr: Cron | None = None
    rate_limit_rpm: Rate = 30


class UpdateKbSource(Schema):
    base_url: BaseUrl | None = None
    config: dict[str, Any] | None = None
    enabled: bool | None = None
    cron_expr: Cron | None = None
    rate_limit_rpm: Rate | None = None

    @model_validator(mode="after")
    def validate_changes(self) -> Self:
        for key in self.model_fields_set - {"cron_expr"}:
            if getattr(self, key) is None:
                raise ValueError(f"{key} cannot be null")
        return self


class KbSourceInfo(CreateKbSource):
    id: UUID
    created_by_id: UUID | None
    last_run_at: datetime | None
    created_at: datetime
    updated_at: datetime


class Counts(Schema):
    fetched_count: int
    ingested_count: int
    deduped_count: int
    failed_count: int


class KbCrawlRunInfo(Counts):
    id: UUID
    source_id: UUID | None
    trigger_type: str
    status: str
    celery_task_id: str | None
    error_message: str | None
    stats: dict[str, Any]
    triggered_by_id: UUID | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime


class KbDocumentInfo(Schema):
    id: UUID
    title: str
    doc_type: str
    authors: list[str]
    venue: str
    published_year: int | None
    doi: str | None
    external_id: str | None
    source_url: str
    source_id: UUID | None
    crawl_run_id: UUID | None
    file_name: str
    mime_type: str
    sha256: str
    parse_status: str
    review_status: str
    page_count: int
    version: int
    provenance: dict[str, Any]
    created_at: datetime
    updated_at: datetime


class BatchUploadResponse(Counts):
    run: KbCrawlRunInfo
    documents: list[KbDocumentInfo]
    errors: list[str]


async def _source(session, source_id):
    record = await session.get(KbSource, source_id, with_for_update=True)
    if record is None:
        raise AuthError(404, "KB_SOURCE_NOT_FOUND", "Source not found")
    return record


async def _dispatch(request, actor_id, source_id, retry_of=None):
    # Publish only after the worker can see the run on its own connection.
    sessions = request.app.state.db.session_factory
    async with sessions.begin() as session:
        await _source(session, source_id)
        run = KbCrawlRun(
            source_id=source_id,
            trigger_type="manual",
            status="pending",
            triggered_by_id=actor_id,
            stats={"retry_of": str(retry_of)} if retry_of else {},
        )
        session.add(run)
        await session.flush()
        audit(
            session,
            request,
            actor_id,
            "kb.crawl.retry" if retry_of else "kb.crawl.trigger",
            "crawl_run",
            run.id,
        )
    try:
        dispatcher: TaskDispatcher = request.app.state.task_dispatcher
        task_id = await dispatcher.enqueue_crawl(run.id)
    except Exception as exc:
        async with sessions.begin() as session:
            record = await session.get_one(KbCrawlRun, run.id, with_for_update=True)
            if record.status == "pending":
                record.status = "failed"
                record.error_message = "Task dispatch failed"
                record.finished_at = datetime.now(UTC)
        raise AuthError(503, "CRAWL_DISPATCH_FAILED", "Task dispatch failed") from exc
    async with sessions.begin() as session:
        record = await session.get_one(KbCrawlRun, run.id, with_for_update=True)
        record.celery_task_id = task_id
        return KbCrawlRunInfo.model_validate(record)


def crawl_router():
    router = APIRouter(prefix="/api/v1/kb", tags=["kb"])

    @router.get(
        "/sources", operation_id="listKbSources", response_model=Page[KbSourceInfo]
    )
    async def sources(session: Session, paging: Paging, actor: Admin):
        return await paging.fetch(session, select(KbSource), KbSource)

    @router.post(
        "/sources",
        operation_id="createKbSource",
        status_code=201,
        response_model=KbSourceInfo,
    )
    async def create(
        data: CreateKbSource, session: Session, request: Request, actor: Admin
    ):
        record = await session.scalar(
            insert(KbSource)
            .values(**data.model_dump(), created_by_id=actor.id)
            .on_conflict_do_nothing(index_elements=[KbSource.name])
            .returning(KbSource)
        )
        if record is None:
            raise AuthError(409, "KB_SOURCE_NAME_EXISTS", "Source name already exists")
        audit(session, request, actor.id, "kb.source.create", "source", record.id)
        return record

    @router.patch(
        "/sources/{source_id}",
        operation_id="updateKbSource",
        response_model=KbSourceInfo,
    )
    async def update(
        source_id: UUID,
        data: UpdateKbSource,
        session: Session,
        request: Request,
        actor: Admin,
    ):
        record = await _source(session, source_id)
        for name, value in data.model_dump(exclude_unset=True).items():
            setattr(record, name, value)
        audit(session, request, actor.id, "kb.source.update", "source", source_id)
        await session.flush()
        await session.refresh(record)
        return record

    @router.delete(
        "/sources/{source_id}", operation_id="deleteKbSource", status_code=204
    )
    async def delete(source_id: UUID, session: Session, request: Request, actor: Admin):
        await session.delete(await _source(session, source_id))
        audit(session, request, actor.id, "kb.source.delete", "source", source_id)

    @router.post(
        "/sources/{source_id}/trigger",
        operation_id="triggerKbSourceCrawl",
        status_code=202,
        response_model=KbCrawlRunInfo,
    )
    async def trigger(source_id: UUID, request: Request, actor: Admin):
        return await _dispatch(request, actor.id, source_id)

    @router.get(
        "/crawl-runs",
        operation_id="listKbCrawlRuns",
        response_model=Page[KbCrawlRunInfo],
    )
    async def runs(
        session: Session,
        paging: Paging,
        actor: Admin,
        source_id: UUID | None = None,
        status: str | None = None,
    ):
        query = select(KbCrawlRun)
        if source_id:
            query = query.where(KbCrawlRun.source_id == source_id)
        if status:
            query = query.where(KbCrawlRun.status == status)
        return await paging.fetch(session, query, KbCrawlRun)

    @router.post(
        "/crawl-runs/{run_id}/retry",
        operation_id="retryKbCrawlRun",
        status_code=202,
        response_model=KbCrawlRunInfo,
    )
    async def retry(run_id: UUID, session: Session, request: Request, actor: Admin):
        run = await session.get(KbCrawlRun, run_id)
        if run is None:
            raise AuthError(404, "CRAWL_RUN_NOT_FOUND", "Crawl run not found")
        if not run.source_id or run.status not in {"failed", "partial"}:
            raise AuthError(409, "CRAWL_RUN_NOT_RETRYABLE", "Run cannot be retried")
        return await _dispatch(request, actor.id, run.source_id, run.id)

    @router.post(
        "/documents/upload",
        operation_id="uploadKbDocuments",
        status_code=201,
        response_model=BatchUploadResponse,
    )
    async def upload(
        files: list[UploadFile],
        session: Session,
        request: Request,
        actor: Editor,
        doc_type: Annotated[DocType, Form()] = "paper",
        venue: Annotated[str, Form(max_length=256)] = "",
        published_year: Annotated[int | None, Form()] = None,
    ):
        remaining = TOTAL_LIMIT
        uploads = []
        if len(files) > 50:
            raise AuthError(413, "UPLOAD_TOO_LARGE", "Too many uploaded files")
        for file in files:
            data = await file.read(remaining + 1)
            remaining -= len(data)
            if remaining < 0:
                raise AuthError(413, "UPLOAD_TOO_LARGE", "Upload exceeds byte limit")
            uploads.append((file.filename or "", file.content_type or "", data))
        candidates = extract_upload_candidates(
            uploads, doc_type=doc_type, venue=venue, published_year=published_year
        )
        run = KbCrawlRun(
            trigger_type="upload",
            status="running",
            triggered_by_id=actor.id,
            started_at=datetime.now(UTC),
        )
        session.add(run)
        await session.flush()
        result = await ingest_candidates(
            session,
            request.app.state.storage,
            candidates,
            crawl_run_id=run.id,
            uploaded_by_id=actor.id,
        )
        result.finish(run)
        audit(session, request, actor.id, "kb.documents.upload", "crawl_run", run.id)
        return dict(
            run=run,
            documents=result.documents,
            errors=result.errors,
            **Counts.model_validate(run).model_dump(),
        )

    @router.get(
        "/documents",
        operation_id="listKbDocuments",
        response_model=Page[KbDocumentInfo],
    )
    async def documents(
        session: Session,
        paging: Paging,
        actor: Reader,
        q: str | None = None,
        doc_type: DocType | None = None,
        parse_status: str | None = None,
        review_status: str | None = None,
    ):
        query = select(KbDocument)
        for column, value in (
            (KbDocument.doc_type, doc_type),
            (KbDocument.parse_status, parse_status),
            (KbDocument.review_status, review_status),
        ):
            if value:
                query = query.where(column == value)
        if q:
            query = query.where(
                or_(
                    KbDocument.title.bool_op("&@")(q), KbDocument.venue.bool_op("&@")(q)
                )
            )
        return await paging.fetch(session, query, KbDocument)

    @router.get(
        "/documents/{doc_id}/download-url",
        operation_id="getKbDocumentDownloadUrl",
        response_model=PresignedUrl,
    )
    async def download(doc_id: UUID, session: Session, request: Request, actor: Reader):
        doc = await session.get(KbDocument, doc_id)
        if doc is None:
            raise AuthError(404, "KB_DOCUMENT_NOT_FOUND", "Document not found")
        if not doc.oss_key:
            raise AuthError(
                404, "KB_DOCUMENT_FILE_MISSING", "Document has no stored file"
            )
        return request.app.state.storage.presign_get(
            doc.oss_key,
            download_filename=doc.file_name or None,
            content_type=doc.mime_type,
        )

    return router
