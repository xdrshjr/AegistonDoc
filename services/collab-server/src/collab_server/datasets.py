from datetime import datetime
from pathlib import PurePath
from typing import Annotated, cast
from uuid import UUID, uuid4

import structlog
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    Query,
    Request,
    UploadFile,
)
from polars import DataFrame
from pydantic import StringConstraints
from shared_py.auth.accounts import audit
from shared_py.auth.dependencies import (
    PrincipalContext,
    Session,
    require_workspace_roles,
)
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError
from shared_py.storage import ObjectStorage, StorageError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from . import dataset_frames as frames
from .models import Dataset
from .workspaces import workspace_id

Member = Annotated[PrincipalContext, Depends(require_workspace_roles())]
Writer = Annotated[
    PrincipalContext, Depends(require_workspace_roles("ws_owner", "ws_editor"))
]
Name = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        min_length=1,
        max_length=255,
        pattern=r"^[^\x00-\x1f\x7f]+$",
    ),
]
log = structlog.get_logger(__name__)


router = APIRouter(prefix="/api/v1/datasets", tags=["datasets"])


class DatasetInfo(Schema):
    id: UUID
    workspace_id: UUID
    name: str
    description: str | None
    file_format: frames.FileFormat
    row_count: int | None
    columns_json: list[frames.DatasetColumn]
    summary_json: frames.DatasetSummary
    created_by_id: UUID
    created_at: datetime
    updated_at: datetime


class DatasetDetail(DatasetInfo):
    preview_rows: list[frames.PreviewRow]


class CleanResult(Schema):
    before: frames.CleanCounts
    after: frames.CleanCounts
    columns: list[frames.DatasetColumn]
    summary: frames.DatasetSummary
    preview_rows: list[frames.PreviewRow]
    dataset: DatasetInfo | None = None


def _storage(request: Request) -> ObjectStorage:
    return request.app.state.storage


async def _dataset(
    session: AsyncSession,
    actor: PrincipalContext,
    dataset_id: UUID,
    *,
    lock: bool = False,
) -> Dataset:
    statement = select(Dataset).where(
        Dataset.workspace_id == workspace_id(actor), Dataset.id == dataset_id
    )
    if lock:
        statement = statement.with_for_update()
    result = await session.scalar(statement.execution_options(populate_existing=True))
    if result is None:
        raise AuthError(404, "DATASET_NOT_FOUND", "Dataset not found")
    return result


async def _cleanup(storage: ObjectStorage, key: str) -> None:
    try:
        await storage.delete(key)
    except StorageError:
        log.warning("Dataset object cleanup failed", storage_key=key, exc_info=True)


async def _read(
    session: AsyncSession,
    request: Request,
    actor: PrincipalContext,
    dataset: Dataset,
    *,
    lock: bool = False,
) -> tuple[Dataset, DataFrame]:
    storage = _storage(request)
    for attempt in range(3):
        key = dataset.storage_key
        try:
            content = await storage.get_bytes(key)
        except StorageError as exc:
            if lock or exc.status_code != 404 or attempt == 2:
                raise
            dataset = await _dataset(session, actor, dataset.id)
            if dataset.storage_key == key:
                raise
        else:
            # New writes use versioned Parquet objects. Older rows can reference a source upload.
            source_format = (
                "parquet" if key.endswith(".parquet") else dataset.file_format
            )
            return dataset, await run_in_threadpool(
                frames.read_frame, content, cast(frames.FileFormat, source_format)
            )
    raise AssertionError("Unreachable dataset read")


def _store_stats(
    dataset: Dataset,
    row_count: int,
    columns: list[frames.DatasetColumn],
    summary: frames.DatasetSummary,
) -> None:
    dataset.row_count = row_count
    dataset.columns_json = [column.model_dump() for column in columns]
    dataset.summary_json = summary.model_dump()


async def _persist(
    request: Request,
    session: AsyncSession,
    actor: PrincipalContext,
    dataset: Dataset,
    content: bytes,
    *,
    source_id: UUID | None = None,
    save_as_new: bool = False,
) -> DatasetInfo:
    key = f"collab/{dataset.workspace_id}/datasets/{dataset.id}/{uuid4()}.parquet"
    storage = _storage(request)
    try:
        await storage.put_bytes(
            key, content, content_type="application/vnd.apache.parquet"
        )
        dataset.storage_key = key
        session.add(dataset)
        details = (
            {"source_id": str(source_id), "save_as_new": save_as_new}
            if source_id
            else {}
        )
        audit(
            session,
            request,
            actor.user_id,
            "dataset.clean" if source_id else "dataset.create",
            "dataset",
            dataset.id,
            dataset.workspace_id,
            **details,
        )
        await session.flush()
        await session.refresh(dataset)
        return DatasetInfo.model_validate(dataset)
    except Exception:
        # The request transaction has not reached its commit boundary.
        await _cleanup(storage, key)
        raise


def _new(
    actor: PrincipalContext, name: str, description: str | None, file_format: str
) -> Dataset:
    return Dataset(
        id=uuid4(),
        workspace_id=workspace_id(actor),
        name=name,
        description=description,
        file_format=file_format,
        created_by_id=actor.user_id,
    )


@router.get("", operation_id="listDatasets")
async def list_datasets(session: Session, actor: Member) -> list[DatasetInfo]:
    rows = await session.scalars(
        select(Dataset)
        .where(Dataset.workspace_id == workspace_id(actor))
        .order_by(Dataset.created_at.desc(), Dataset.id)
    )
    return [DatasetInfo.model_validate(row) for row in rows]


@router.post(
    "",
    operation_id="createDataset",
    status_code=201,
    max_body_size=frames.MAX_UPLOAD_BYTES + 128 * 1024,
    form_limits={"max_files": 1, "max_fields": 2, "max_part_size": 16 * 1024},
)
async def create_dataset(
    request: Request,
    actor: Writer,
    session: Session,
    file: Annotated[UploadFile, File()],
    name: Annotated[Name | None, Form()] = None,
    description: Annotated[str | None, Form(max_length=4000)] = None,
) -> DatasetInfo:
    filename = PurePath((file.filename or "").replace("\\", "/"))
    extension = filename.suffix[1:].lower()
    if extension not in frames.FORMATS:
        raise AuthError(
            415, "UNSUPPORTED_DATASET_FORMAT", "Upload CSV, JSON, Parquet, or XLSX"
        )
    if file.size is not None and file.size > frames.MAX_UPLOAD_BYTES:
        raise AuthError(413, "DATASET_TOO_LARGE", "Dataset upload exceeds 16 MiB")
    content = await file.read(frames.MAX_UPLOAD_BYTES + 1)
    if len(content) > frames.MAX_UPLOAD_BYTES:
        raise AuthError(413, "DATASET_TOO_LARGE", "Dataset upload exceeds 16 MiB")
    if not content:
        raise AuthError(422, "INVALID_DATASET", "The uploaded file is empty")

    def prepare():
        frame = frames.read_frame(content, cast(frames.FileFormat, extension))
        return frame.height, *frames.describe(frame), frames.parquet_bytes(frame)

    row_count, columns, summary, parquet = await run_in_threadpool(prepare)
    fallback_name = "".join(
        char for char in filename.stem if ord(char) >= 32 and ord(char) != 127
    )
    dataset = _new(
        actor, name or fallback_name.strip()[:255] or "Dataset", description, extension
    )
    _store_stats(dataset, row_count, columns, summary)
    return await _persist(request, session, actor, dataset, parquet)


@router.get("/{dataset_id}", operation_id="getDataset")
async def get_dataset(
    dataset_id: UUID,
    request: Request,
    session: Session,
    actor: Member,
    preview_limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> DatasetDetail:
    dataset, frame = await _read(
        session, request, actor, await _dataset(session, actor, dataset_id)
    )
    info = DatasetInfo.model_validate(dataset).model_dump()
    if dataset.row_count is None or not dataset.columns_json:
        columns, summary = await run_in_threadpool(frames.describe, frame)
        info.update(row_count=frame.height, columns_json=columns, summary_json=summary)
    return DatasetDetail(
        **info,
        preview_rows=await run_in_threadpool(frames.preview, frame, preview_limit),
    )


@router.delete("/{dataset_id}", operation_id="deleteDataset", status_code=204)
async def delete_dataset(
    dataset_id: UUID,
    request: Request,
    session: Session,
    actor: Writer,
    background: BackgroundTasks,
) -> None:
    dataset = await _dataset(session, actor, dataset_id, lock=True)
    await session.delete(dataset)
    audit(
        session,
        request,
        actor.user_id,
        "dataset.delete",
        "dataset",
        dataset.id,
        dataset.workspace_id,
    )
    background.add_task(_cleanup, _storage(request), dataset.storage_key)


def _clean(
    frame: DataFrame, data: frames.CleanDataset
) -> tuple[CleanResult, bytes | None]:
    cleaned = frames.clean_frame(frame, data.operations)
    columns, summary = frames.describe(cleaned)
    return (
        CleanResult(
            before=frames.counts(frame),
            after=frames.counts(cleaned),
            columns=columns,
            summary=summary,
            preview_rows=frames.preview(cleaned),
        ),
        None if data.preview_only else frames.parquet_bytes(cleaned),
    )


@router.post("/{dataset_id}/clean", operation_id="cleanDataset")
async def clean_dataset(
    dataset_id: UUID,
    data: frames.CleanDataset,
    request: Request,
    session: Session,
    actor: Member,
    background: BackgroundTasks,
) -> CleanResult:
    if data.preview_only:
        _, frame = await _read(
            session, request, actor, await _dataset(session, actor, dataset_id)
        )
        preview, _ = await run_in_threadpool(_clean, frame, data)
        return preview
    if actor.ws_role not in {"ws_owner", "ws_editor"}:
        raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")

    source = await _dataset(session, actor, dataset_id, lock=True)
    _, frame = await _read(session, request, actor, source, lock=True)
    result, content = await run_in_threadpool(_clean, frame, data)
    assert content is not None
    target = (
        _new(
            actor,
            f"{source.name[:245]} (cleaned)",
            source.description,
            source.file_format,
        )
        if data.save_as_new
        else source
    )
    old_key = source.storage_key
    _store_stats(target, result.after.row_count, result.columns, result.summary)
    result.dataset = await _persist(
        request,
        session,
        actor,
        target,
        content,
        source_id=source.id,
        save_as_new=data.save_as_new,
    )
    if not data.save_as_new:
        background.add_task(_cleanup, _storage(request), old_key)
    return result


@router.post("/{dataset_id}/aggregate", operation_id="aggregateDataset")
async def aggregate_dataset(
    dataset_id: UUID,
    data: frames.AggregateDataset,
    request: Request,
    session: Session,
    actor: Member,
) -> frames.ChartData:
    _, frame = await _read(
        session, request, actor, await _dataset(session, actor, dataset_id)
    )
    return await run_in_threadpool(frames.aggregate, frame, data)
