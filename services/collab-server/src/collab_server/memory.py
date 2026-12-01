"""Checkpoint, workspace file and personal preference persistence."""

import asyncio
import re
from collections.abc import AsyncGenerator, Callable, Generator
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Query, Request, Response
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import (
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
)
from langgraph.checkpoint.postgres import PostgresSaver
from langgraph.store.base import Item
from langgraph.store.postgres import PostgresStore
from psycopg import Connection
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import Field
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError
from shared_py.db.models import AuditLog
from shared_py.db.session import rls_session_scope
from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from .models import ProjectMemory
from .workspaces import Member, Writer, workspace_id

router = APIRouter(prefix="/api/v1/memories", tags=["memories"])

FileScope = Literal["workspace_outline", "glossary", "workspace_note"]
_FILE_SCOPES = ("workspace_outline", "glossary", "workspace_note")
_CHECKPOINT_TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")
_PREFERENCE_SCOPE = "user_preference"
_WRITE_ROLES = ("ws_owner", "ws_editor")

FilePath = Annotated[str, Field(min_length=1, max_length=255)]
PreferenceKey = Annotated[
    str, Field(min_length=1, max_length=255, pattern=r"^[^\x00]+$")
]
Markdown = Annotated[str, Field(max_length=1_000_000, pattern=r"^[^\x00]*$")]


class MemoryFileWrite(Schema):
    path: FilePath
    content_markdown: Markdown


class MemoryFile(MemoryFileWrite):
    scope: FileScope
    updated_at: datetime


class PreferenceWrite(Schema):
    key: PreferenceKey
    content_markdown: Markdown


class Preference(PreferenceWrite):
    updated_at: datetime


def normalize_path(path: str) -> str:
    parts = path.removeprefix("/").split("/")
    if (
        any(part in {"", ".", ".."} for part in parts)
        or re.search(r"[\\:\x00-\x1f\x7f]", path)
        or len("/".join(parts)) >= 255
    ):
        raise AuthError(422, "INVALID_MEMORY_PATH", "Invalid virtual file path")
    return "/" + "/".join(parts)


def _file_scope(path: str) -> FileScope:
    if path == "/outline.md":
        return "workspace_outline"
    if path == "/glossary.md":
        return "glossary"
    return "workspace_note"


def _as_file(row: ProjectMemory) -> MemoryFile:
    return MemoryFile(
        path=row.memory_key,
        scope=_file_scope(row.memory_key),
        content_markdown=row.content_markdown,
        updated_at=row.updated_at,
    )


def _as_preference(row: ProjectMemory) -> Preference:
    return Preference(
        key=row.memory_key,
        content_markdown=row.content_markdown,
        updated_at=row.updated_at,
    )


def checkpoint_config(workspace: UUID, thread_id: UUID) -> RunnableConfig:
    return {
        "configurable": {"thread_id": f"{workspace}:{thread_id}", "checkpoint_ns": ""}
    }


async def clear_thread_checkpoints(
    session: AsyncSession, thread_id: UUID, workspace: UUID
) -> None:
    """Delete checkpoints in the same RLS transaction as the chat thread."""
    await session.execute(
        text("SELECT set_config('app.memory_thread_id', :thread, true)"),
        {"thread": str(thread_id)},
    )
    for table in _CHECKPOINT_TABLES:
        await session.execute(
            text(f"DELETE FROM collab_memory.{table} WHERE thread_id = :key"),
            {"key": f"{workspace}:{thread_id}"},
        )


class MemoryService:
    def __init__(self, database_url: str, sessions: async_sessionmaker[AsyncSession]):
        self.sessions = sessions
        dsn = make_url(database_url).set(drivername="postgresql")
        self._pool = ConnectionPool[Connection[DictRow]](
            dsn.render_as_string(hide_password=False),
            kwargs={
                "row_factory": dict_row,
                "options": "-c search_path=collab_memory,public",
            },
            min_size=0,
            max_size=8,
            timeout=10,
            open=False,
        )

    @asynccontextmanager
    async def lifespan(self) -> AsyncGenerator[None]:
        # Sync psycopg in workers works with Windows' default ProactorEventLoop.
        self._pool.open()
        try:
            yield
        finally:
            await asyncio.to_thread(self._pool.close)

    @contextmanager
    def _connection(self, actor: PrincipalContext) -> Generator[Connection[DictRow]]:
        with self._pool.connection() as conn:
            conn.execute(
                "SELECT set_config('app.current_user_id', %s, true), "
                "set_config('app.memory_workspace_id', %s, true)",
                (str(actor.user_id), str(workspace_id(actor))),
            )
            yield conn

    async def run_checkpoint[T](
        self,
        actor: PrincipalContext,
        thread_id: UUID,
        operation: Callable[[PostgresSaver, RunnableConfig], T],
        *,
        write: bool = False,
    ) -> T:
        """Run a synchronous LangGraph checkpoint operation in a scoped worker."""
        workspace = workspace_id(actor)

        def run() -> T:
            with self._connection(actor) as conn:
                if write:
                    self._require_writer(actor)
                    row = conn.execute(
                        "SELECT id FROM public.chat_threads WHERE workspace_id = %s AND id = %s "
                        "AND public.has_workspace_role(workspace_id, ARRAY['ws_owner', 'ws_editor']) FOR UPDATE",
                        (workspace, thread_id),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT id FROM public.chat_threads WHERE workspace_id = %s AND id = %s",
                        (workspace, thread_id),
                    ).fetchone()
                if row is None:
                    raise AuthError(404, "THREAD_NOT_FOUND", "Chat thread not found")
                conn.execute(
                    "SELECT set_config('app.memory_thread_id', %s, true)",
                    (str(thread_id),),
                )
                return operation(
                    PostgresSaver(conn), checkpoint_config(workspace, thread_id)
                )

        return await asyncio.to_thread(run)

    async def get_checkpoint(
        self,
        actor: PrincipalContext,
        thread_id: UUID,
    ) -> CheckpointTuple | None:
        return await self.run_checkpoint(
            actor, thread_id, lambda saver, config: saver.get_tuple(config)
        )

    async def save_checkpoint(
        self,
        actor: PrincipalContext,
        thread_id: UUID,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        return await self.run_checkpoint(
            actor,
            thread_id,
            lambda saver, config: saver.put(config, checkpoint, metadata, new_versions),
            write=True,
        )

    async def clear_checkpoints(self, actor: PrincipalContext, thread_id: UUID) -> None:
        key = f"{workspace_id(actor)}:{thread_id}"
        await self.run_checkpoint(
            actor, thread_id, lambda saver, _: saver.delete_thread(key), write=True
        )

    @staticmethod
    def _require_writer(actor: PrincipalContext) -> None:
        if actor.ws_role not in _WRITE_ROLES:
            raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")

    async def list_files(self, actor: PrincipalContext) -> list[MemoryFile]:
        async with rls_session_scope(self.sessions, actor.user_id) as session:
            rows = await session.scalars(
                select(ProjectMemory)
                .where(
                    ProjectMemory.workspace_id == workspace_id(actor),
                    ProjectMemory.scope.in_(_FILE_SCOPES),
                )
                .order_by(ProjectMemory.memory_key)
            )
            return [_as_file(row) for row in rows]

    async def read_file(self, actor: PrincipalContext, path: str) -> MemoryFile:
        path = normalize_path(path)
        async with rls_session_scope(self.sessions, actor.user_id) as session:
            row = await session.scalar(
                select(ProjectMemory).where(
                    ProjectMemory.workspace_id == workspace_id(actor),
                    ProjectMemory.scope == _file_scope(path),
                    ProjectMemory.memory_key == path,
                )
            )
            if row is None:
                raise AuthError(404, "MEMORY_FILE_NOT_FOUND", "Memory file not found")
            return _as_file(row)

    async def write_file(
        self, actor: PrincipalContext, path: str, content: str
    ) -> MemoryFile:
        self._require_writer(actor)
        path = normalize_path(path)
        stmt = insert(ProjectMemory).values(
            workspace_id=workspace_id(actor),
            scope=_file_scope(path),
            memory_key=path,
            content_markdown=content,
        )
        async with rls_session_scope(self.sessions, actor.user_id) as session:
            row = (
                await session.scalars(
                    stmt.on_conflict_do_update(
                        index_elements=["workspace_id", "scope", "memory_key"],
                        index_where=text("scope <> 'user_preference'"),
                        set_={
                            "content_markdown": stmt.excluded.content_markdown,
                            "updated_at": text("now()"),
                        },
                    ).returning(ProjectMemory)
                )
            ).one()
            return _as_file(row)

    async def delete_file(self, actor: PrincipalContext, path: str) -> None:
        self._require_writer(actor)
        path = normalize_path(path)
        async with rls_session_scope(self.sessions, actor.user_id) as session:
            removed = await session.scalar(
                delete(ProjectMemory)
                .where(
                    ProjectMemory.workspace_id == workspace_id(actor),
                    ProjectMemory.scope == _file_scope(path),
                    ProjectMemory.memory_key == path,
                )
                .returning(ProjectMemory.id)
            )
            if removed is None:
                raise AuthError(404, "MEMORY_FILE_NOT_FOUND", "Memory file not found")

    async def write_preference(
        self,
        actor: PrincipalContext,
        key: str,
        content: str,
        *,
        audit_record: AuditLog | None = None,
    ) -> Preference:
        self._require_writer(actor)
        workspace = workspace_id(actor)

        def write() -> Preference:
            # Keep the searchable projection and the LangGraph item in one transaction.
            with self._connection(actor) as conn:
                row = conn.execute(
                    """
                    INSERT INTO public.project_memories
                        (id, workspace_id, owner_user_id, scope, memory_key, content_markdown)
                    VALUES (gen_random_uuid(), %s, %s, 'user_preference', %s, %s)
                    ON CONFLICT (workspace_id, owner_user_id, scope, memory_key)
                        WHERE scope = 'user_preference'
                    DO UPDATE SET content_markdown = EXCLUDED.content_markdown, updated_at = now()
                    RETURNING updated_at
                    """,
                    (workspace, actor.user_id, key, content),
                ).fetchone()
                assert row is not None
                PostgresStore(conn).put(
                    ("preferences", str(workspace), str(actor.user_id)),
                    key,
                    {"content_markdown": content},
                    index=False,
                )
                if audit_record is not None:
                    conn.execute(
                        """
                        INSERT INTO public.audit_logs
                            (id, actor_user_id, actor_type, action, resource_type, resource_id,
                             workspace_id, trace_id, ip_address, details)
                        VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s, %s)
                        """,
                        (
                            audit_record.actor_user_id,
                            audit_record.actor_type,
                            audit_record.action,
                            audit_record.resource_type,
                            audit_record.resource_id,
                            audit_record.workspace_id,
                            audit_record.trace_id,
                            audit_record.ip_address,
                            Jsonb(audit_record.details),
                        ),
                    )
                return Preference(
                    key=key, content_markdown=content, updated_at=row["updated_at"]
                )

        return await asyncio.to_thread(write)

    async def get_preference(self, actor: PrincipalContext, key: str) -> Item | None:
        workspace = workspace_id(actor)

        def read() -> Item | None:
            with self._connection(actor) as conn:
                return PostgresStore(conn).get(
                    ("preferences", str(workspace), str(actor.user_id)), key
                )

        return await asyncio.to_thread(read)

    async def search_preferences(
        self,
        actor: PrincipalContext,
        query: str | None = None,
        *,
        limit: int = 50,
    ) -> list[Preference]:
        stmt = select(ProjectMemory).where(
            ProjectMemory.workspace_id == workspace_id(actor),
            ProjectMemory.owner_user_id == actor.user_id,
            ProjectMemory.scope == _PREFERENCE_SCOPE,
        )
        async with rls_session_scope(self.sessions, actor.user_id) as session:
            if query and query.strip():
                # Escape PGroonga's query-language control characters as a literal phrase.
                literal = query.strip().replace("\\", "\\\\").replace('"', '\\"')
                stmt = stmt.where(
                    text(
                        "ARRAY[memory_key::text, content_markdown] OPERATOR(public.&@~) :query"
                    )
                ).params(query=f'"{literal}"')
            rows = await session.scalars(
                stmt.order_by(
                    ProjectMemory.updated_at.desc(), ProjectMemory.memory_key
                ).limit(limit)
            )
            return [_as_preference(row) for row in rows]


def _memory(request: Request) -> MemoryService:
    return request.app.state.memory


@router.get("/files", operation_id="listMemoryFiles", response_model=list[MemoryFile])
async def list_memory_files(request: Request, actor: Member):
    return await _memory(request).list_files(actor)


@router.get("/files/content", operation_id="readMemoryFile", response_model=MemoryFile)
async def read_memory_file(request: Request, actor: Member, path: FilePath):
    return await _memory(request).read_file(actor, path)


@router.put("/files", operation_id="writeMemoryFile", response_model=MemoryFile)
async def write_memory_file(data: MemoryFileWrite, request: Request, actor: Writer):
    return await _memory(request).write_file(actor, data.path, data.content_markdown)


@router.delete("/files", operation_id="deleteMemoryFile", status_code=204)
async def delete_memory_file(
    request: Request, actor: Writer, path: FilePath
) -> Response:
    await _memory(request).delete_file(actor, path)
    return Response(status_code=204)


@router.get(
    "/preferences", operation_id="searchPreferences", response_model=list[Preference]
)
async def search_preferences(
    request: Request,
    actor: Member,
    q: Annotated[str | None, Query(max_length=255, pattern=r"^[^\x00]*$")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
):
    return await _memory(request).search_preferences(actor, q, limit=limit)


@router.put("/preferences", operation_id="writePreference", response_model=Preference)
async def write_preference(data: PreferenceWrite, request: Request, actor: Writer):
    return await _memory(request).write_preference(
        actor, data.key, data.content_markdown
    )
