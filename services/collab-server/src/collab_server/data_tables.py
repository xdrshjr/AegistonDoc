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

from . import data_table_frames as frames
from .models import DataTable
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


router = APIRouter(prefix="/api/v1/data-tables", tags=["data-tables"])


class DataTableInfo(Schema):
    id: UUID
    workspace_id: UUID
    name: str
    description: str | None
    file_format: frames.FileFormat
    row_count: int | None
    columns_json: list[frames.DataTableColumn]
    summary_json: frames.DataTableSummary
    created_by_id: UUID
    created_at: datetime
    updated_at: datetime


class DataTableDetail(DataTableInfo):
    preview_rows: list[frames.PreviewRow]


class CleanResult(Schema):
    before: frames.CleanCounts
    after: frames.CleanCounts
    columns: list[frames.DataTableColumn]
    summary: frames.DataTableSummary
    preview_rows: list[frames.PreviewRow]
    table: DataTableInfo | None = None


def _storage(request: Request) -> ObjectStorage:
    return request.app.state.storage


async def _data_table(
    session: AsyncSession,
    actor: PrincipalContext,
    table_id: UUID,
    *,
    lock: bool = False,
) -> DataTable:
    statement = select(DataTable).where(
        DataTable.workspace_id == workspace_id(actor), DataTable.id == table_id
    )
    if lock:
        statement = statement.with_for_update()
    result = await session.scalar(statement.execution_options(populate_existing=True))
    if result is None:
        raise AuthError(404, "DATA_TABLE_NOT_FOUND", "Data table not found")
    return result


async def _cleanup(storage: ObjectStorage, key: str) -> None:
    try:
        await storage.delete(key)
    except StorageError:
        log.warning("Data table object cleanup failed", storage_key=key, exc_info=True)


async def _read(
    session: AsyncSession,
    request: Request,
    actor: PrincipalContext,
    table: DataTable,
    *,
    lock: bool = False,
) -> tuple[DataTable, DataFrame]:
    storage = _storage(request)
    for attempt in range(3):
        key = table.storage_key
        try:
            content = await storage.get_bytes(key)
        except StorageError as exc:
            if lock or exc.status_code != 404 or attempt == 2:
                raise
            table = await _data_table(session, actor, table.id)
            if table.storage_key == key:
                raise
        else:
            # New writes use versioned Parquet objects. Older rows can reference a source upload.
            source_format = "parquet" if key.endswith(".parquet") else table.file_format
            return table, await run_in_threadpool(
                frames.read_frame, content, cast(frames.FileFormat, source_format)
            )
    raise AssertionError("Unreachable table read")


def _store_stats(
    table: DataTable,
    row_count: int,
    columns: list[frames.DataTableColumn],
    summary: frames.DataTableSummary,
) -> None:
    table.row_count = row_count
    table.columns_json = [column.model_dump() for column in columns]
    table.summary_json = summary.model_dump()


async def _persist(
    request: Request,
    session: AsyncSession,
    actor: PrincipalContext,
    table: DataTable,
    content: bytes,
    *,
    source_id: UUID | None = None,
    save_as_new: bool = False,
) -> DataTableInfo:
    key = f"collab/{table.workspace_id}/data-tables/{table.id}/{uuid4()}.parquet"
    storage = _storage(request)
    try:
        await storage.put_bytes(
            key, content, content_type="application/vnd.apache.parquet"
        )
        table.storage_key = key
        session.add(table)
        details = (
            {"source_id": str(source_id), "save_as_new": save_as_new}
            if source_id
            else {}
        )
        audit(
            session,
            request,
            actor.user_id,
            "data_table.clean" if source_id else "data_table.create",
            "data_table",
            table.id,
            table.workspace_id,
            **details,
        )
        await session.flush()
        await session.refresh(table)
        return DataTableInfo.model_validate(table)
    except Exception:
        # The request transaction has not reached its commit boundary.
        await _cleanup(storage, key)
        raise


def _new(
    actor: PrincipalContext, name: str, description: str | None, file_format: str
) -> DataTable:
    return DataTable(
        id=uuid4(),
        workspace_id=workspace_id(actor),
        name=name,
        description=description,
        file_format=file_format,
        created_by_id=actor.user_id,
    )


@router.get("", operation_id="listDataTables")
async def list_data_tables(session: Session, actor: Member) -> list[DataTableInfo]:
    rows = await session.scalars(
        select(DataTable)
        .where(DataTable.workspace_id == workspace_id(actor))
        .order_by(DataTable.created_at.desc(), DataTable.id)
    )
    return [DataTableInfo.model_validate(row) for row in rows]


@router.post(
    "",
    operation_id="createDataTable",
    status_code=201,
    max_body_size=frames.MAX_UPLOAD_BYTES + 128 * 1024,
    form_limits={"max_files": 1, "max_fields": 2, "max_part_size": 16 * 1024},
)
async def create_data_table(
    request: Request,
    actor: Writer,
    session: Session,
    file: Annotated[UploadFile, File()],
    name: Annotated[Name | None, Form()] = None,
    description: Annotated[str | None, Form(max_length=4000)] = None,
) -> DataTableInfo:
    filename = PurePath((file.filename or "").replace("\\", "/"))
    extension = filename.suffix[1:].lower()
    if extension not in frames.FORMATS:
        raise AuthError(
            415,
            "UNSUPPORTED_DATA_TABLE_FORMAT",
            "Upload CSV, JSON, Parquet, or XLSX",
        )
    if file.size is not None and file.size > frames.MAX_UPLOAD_BYTES:
        raise AuthError(413, "DATA_TABLE_TOO_LARGE", "Data table upload exceeds 16 MiB")
    content = await file.read(frames.MAX_UPLOAD_BYTES + 1)
    if len(content) > frames.MAX_UPLOAD_BYTES:
        raise AuthError(413, "DATA_TABLE_TOO_LARGE", "Data table upload exceeds 16 MiB")
    if not content:
        raise AuthError(422, "INVALID_DATA_TABLE", "The uploaded file is empty")

    def prepare():
        frame = frames.read_frame(content, cast(frames.FileFormat, extension))
        return frame.height, *frames.describe(frame), frames.parquet_bytes(frame)

    row_count, columns, summary, parquet = await run_in_threadpool(prepare)
    fallback_name = "".join(
        char for char in filename.stem if ord(char) >= 32 and ord(char) != 127
    )
    table = _new(
        actor,
        name or fallback_name.strip()[:255] or "Data table",
        description,
        extension,
    )
    _store_stats(table, row_count, columns, summary)
    return await _persist(request, session, actor, table, parquet)


@router.get("/{table_id}", operation_id="getDataTable")
async def get_data_table(
    table_id: UUID,
    request: Request,
    session: Session,
    actor: Member,
    preview_limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> DataTableDetail:
    table, frame = await _read(
        session, request, actor, await _data_table(session, actor, table_id)
    )
    info = DataTableInfo.model_validate(table).model_dump()
    if table.row_count is None or not table.columns_json:
        columns, summary = await run_in_threadpool(frames.describe, frame)
        info.update(row_count=frame.height, columns_json=columns, summary_json=summary)
    return DataTableDetail(
        **info,
        preview_rows=await run_in_threadpool(frames.preview, frame, preview_limit),
    )


@router.delete("/{table_id}", operation_id="deleteDataTable", status_code=204)
async def delete_data_table(
    table_id: UUID,
    request: Request,
    session: Session,
    actor: Writer,
    background: BackgroundTasks,
) -> None:
    table = await _data_table(session, actor, table_id, lock=True)
    await session.delete(table)
    audit(
        session,
        request,
        actor.user_id,
        "data_table.delete",
        "data_table",
        table.id,
        table.workspace_id,
    )
    background.add_task(_cleanup, _storage(request), table.storage_key)


def _clean(
    frame: DataFrame, data: frames.CleanDataTable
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


@router.post("/{table_id}/clean", operation_id="cleanDataTable")
async def clean_data_table(
    table_id: UUID,
    data: frames.CleanDataTable,
    request: Request,
    session: Session,
    actor: Member,
    background: BackgroundTasks,
) -> CleanResult:
    if data.preview_only:
        _, frame = await _read(
            session, request, actor, await _data_table(session, actor, table_id)
        )
        preview, _ = await run_in_threadpool(_clean, frame, data)
        return preview
    if actor.ws_role not in {"ws_owner", "ws_editor"}:
        raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")

    source = await _data_table(session, actor, table_id, lock=True)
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
    result.table = await _persist(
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


@router.post("/{table_id}/aggregate", operation_id="aggregateDataTable")
async def aggregate_data_table(
    table_id: UUID,
    data: frames.AggregateDataTable,
    request: Request,
    session: Session,
    actor: Member,
) -> frames.ChartData:
    _, frame = await _read(
        session, request, actor, await _data_table(session, actor, table_id)
    )
    return await run_in_threadpool(frames.aggregate, frame, data)
