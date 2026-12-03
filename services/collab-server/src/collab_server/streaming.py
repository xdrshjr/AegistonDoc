"""Bounded Redis Streams replay for LangGraph-compatible SSE."""

import json
import re
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from typing import Literal, cast, get_args
from uuid import UUID

from redis.asyncio import Redis
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import AuthError
from shared_py.db.session import rls_session_scope
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from .models import ChatThread
from .workspaces import workspace_id

StreamEventType = Literal[
    "metadata",
    "values",
    "messages",
    "messages/partial",
    "messages/complete",
    "updates",
    "custom",
    "error",
    "end",
]
TERMINAL_EVENTS = frozenset({"end", "error"})
WRITE_ROLES = ("ws_owner", "ws_editor")
STREAM_ID = re.compile(r"(0|[1-9][0-9]{0,19})-(0|[1-9][0-9]{0,19})")
_KEEPALIVE = ": keepalive\n\n"
_BATCH_SIZE = 128

# One cursor sequence covers both the workspace stream and its private viewer streams.
_APPEND = """
if ARGV[5] ~= '' and redis.call('GET', KEYS[4]) ~= ARGV[5] then
    return false
end
local time = redis.call('TIME')
local ms = time[1] * 1000 + math.floor(time[2] / 1000)
local seq = 0
local last = redis.call('GET', KEYS[3])
if last then
    local last_ms, last_seq = string.match(last, '^(%d+)-(%d+)$')
    if ms <= tonumber(last_ms) then
        ms = tonumber(last_ms)
        seq = tonumber(last_seq) + 1
    end
end
local id = string.format('%.0f-%.0f', ms, seq)
redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[1], id,
           'event', ARGV[3], 'data', ARGV[4])
redis.call('SET', KEYS[3], id, 'EX', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[2])
if ARGV[3] == 'metadata' then
    redis.call('SET', KEYS[2], id, 'EX', ARGV[2])
else
    redis.call('EXPIRE', KEYS[2], ARGV[2])
end
if ARGV[5] ~= '' and (ARGV[3] == 'end' or ARGV[3] == 'error') then
    redis.call('DEL', KEYS[4])
end
return id
"""


async def require_thread(
    session: AsyncSession,
    principal: PrincipalContext,
    thread_id: UUID,
    *,
    lock: bool = False,
) -> ChatThread:
    query = select(ChatThread).where(
        ChatThread.workspace_id == workspace_id(principal), ChatThread.id == thread_id
    )
    thread = await session.scalar(query.with_for_update() if lock else query)
    if thread is None:
        raise AuthError(404, "THREAD_NOT_FOUND", "Chat thread not found")
    return thread


def validate_cursor(value: str) -> str:
    match = STREAM_ID.fullmatch(value)
    if match is None or any(int(part) > 2**64 - 1 for part in match.groups()):
        raise AuthError(422, "INVALID_STREAM_ID", "Invalid Last-Event-ID")
    return value


def _text(value: bytes | str) -> str:
    return value.decode("utf-8") if isinstance(value, bytes) else value


RedisEntry = tuple[bytes | str | None, dict[bytes | str, bytes | str] | None]


@dataclass(frozen=True)
class StreamEvent:
    id: str
    event: str
    data: str

    @classmethod
    def from_entry(cls, entry: RedisEntry) -> "StreamEvent":
        identifier, fields = entry
        assert identifier is not None and fields is not None
        decoded = {_text(key): _text(value) for key, value in fields.items()}
        return cls(_text(identifier), decoded["event"], decoded["data"])

    def encode(self) -> str:
        return f"id: {self.id}\nevent: {self.event}\ndata: {self.data}\n\n"


@dataclass(frozen=True)
class Replay:
    cursor: str
    include_cursor: bool = False
    finished: bool = False
    viewer_run: bool = False


class StreamEventBroker:
    def __init__(
        self,
        cache: Redis,
        sessions: async_sessionmaker[AsyncSession],
        *,
        blocking_cache: Redis,
        max_len: int,
        ttl_seconds: int,
        heartbeat_ms: int,
    ):
        self.cache = cache
        self.blocking_cache = blocking_cache
        self.sessions = sessions
        self.max_len = max_len
        self.ttl_seconds = ttl_seconds
        self.heartbeat_ms = heartbeat_ms

    @staticmethod
    def key(workspace: UUID, thread_id: UUID) -> str:
        return f"collab:stream:{workspace}:{thread_id}"

    @classmethod
    def run_key(
        cls, principal: PrincipalContext, thread_id: UUID, viewer_run: bool
    ) -> str:
        key = cls.key(workspace_id(principal), thread_id)
        return f"{key}:viewer:{principal.user_id}" if viewer_run else key

    async def publish(
        self,
        principal: PrincipalContext,
        thread_id: UUID,
        event: StreamEventType,
        data: object,
        *,
        viewer_run: bool = False,
        run_id: UUID | None = None,
    ) -> StreamEvent:
        """Publish metadata first for each new run, then one terminal event."""
        if not (
            principal.ws_role == "ws_viewer"
            if viewer_run
            else principal.ws_role in WRITE_ROLES
        ):
            raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")
        if event not in get_args(StreamEventType):
            raise ValueError("Unsupported stream event")
        payload = json.dumps(
            data, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        )
        key = self.run_key(principal, thread_id, viewer_run)
        async with rls_session_scope(self.sessions, principal.user_id) as session:
            thread = await require_thread(
                session, principal, thread_id, lock=not viewer_run
            )
            if thread.status == "archived" and not (
                run_id and event in TERMINAL_EVENTS
            ):
                raise AuthError(409, "THREAD_ARCHIVED", "Chat thread is archived")
            identifier = await self.cache.eval(
                _APPEND,
                4,
                key,
                key + ":start",
                self.key(workspace_id(principal), thread_id) + ":sequence",
                key + ":run",
                self.max_len,
                self.ttl_seconds,
                event,
                payload,
                str(run_id) if run_id else "",
            )
            if identifier is None:
                raise AuthError(409, "THREAD_RUN_EXPIRED", "The run lock has expired")
            stream_id = _text(cast(bytes | str, identifier))
            if not viewer_run:
                thread.last_stream_id = stream_id
        return StreamEvent(stream_id, event, payload)

    async def delete(self, workspace: UUID, thread_id: UUID) -> None:
        """Remove the buffer while the caller holds the authorized thread write lock."""
        key = self.key(workspace, thread_id)
        await self.cache.delete(key, key + ":start", key + ":sequence")

    async def prepare(
        self, principal: PrincipalContext, thread_id: UUID, cursor: str | None
    ) -> Replay:
        async with rls_session_scope(self.sessions, principal.user_id) as session:
            await require_thread(session, principal, thread_id)
        viewer_run = False
        if principal.ws_role == "ws_viewer":
            viewer_key = self.run_key(principal, thread_id, True)
            if cursor is None or cursor == "0-0":
                viewer_run = bool(await self.cache.exists(viewer_key))
            else:
                validate_cursor(cursor)
                viewer_run = bool(
                    await self.cache.xrange(viewer_key, min=cursor, max=cursor, count=1)
                )
        key = self.run_key(principal, thread_id, viewer_run)
        if cursor is not None and validate_cursor(cursor) != "0-0":
            entries = await self.cache.xrange(key, min=cursor, max=cursor, count=1)
            if not entries:
                raise AuthError(
                    410, "STREAM_CURSOR_EXPIRED", "Stream cursor is no longer available"
                )
            frame = StreamEvent.from_entry(entries[0])
            return Replay(
                cursor, finished=frame.event in TERMINAL_EVENTS, viewer_run=viewer_run
            )

        async with self.cache.pipeline(transaction=True) as pipe:
            if cursor is None:
                pipe.get(key + ":start")
            pipe.xrange(key, count=1)
            result = await pipe.execute()
        first = result[-1]
        if not first:
            return Replay("0-0", finished=True)
        start = result[0] if cursor is None else None
        earliest = StreamEvent.from_entry(first[0]).id
        if start is not None:
            start = _text(start)
            if _id_parts(start) < _id_parts(earliest):
                raise AuthError(
                    410,
                    "STREAM_CURSOR_EXPIRED",
                    "Stream history is no longer available",
                )
            return Replay(start, include_cursor=True, viewer_run=viewer_run)
        return Replay(earliest, include_cursor=True, viewer_run=viewer_run)

    async def subscribe(
        self, principal: PrincipalContext, thread_id: UUID, replay: Replay
    ) -> AsyncGenerator[str]:
        """Replay retained events and block from the last delivered ID. Cancellation releases XREAD."""
        if replay.finished:
            return
        key = self.run_key(principal, thread_id, replay.viewer_run)
        cursor = replay.cursor
        include_cursor = replay.include_cursor
        while True:
            if include_cursor:
                entries = (
                    await self.cache.xrange(key, min=cursor, count=_BATCH_SIZE) or []
                )
            else:
                batches = cast(
                    list[tuple[bytes | str, list[RedisEntry]]],
                    await self.blocking_cache.xread(
                        {key: cursor}, count=_BATCH_SIZE, block=self.heartbeat_ms
                    ),
                )
                entries = batches[0][1] if batches else []
            async with rls_session_scope(self.sessions, principal.user_id) as session:
                try:
                    await require_thread(session, principal, thread_id)
                except AuthError as exc:
                    if exc.status_code == 404:
                        return
                    raise
            # Detect a gap caused by expiration, deletion or trimming during replay.
            if not await self.cache.xrange(key, min=cursor, max=cursor, count=1):
                yield 'event: error\ndata: {"error":"StreamCursorExpired","message":"Stream history is no longer available"}\n\n'
                return
            include_cursor = False
            if not entries:
                yield _KEEPALIVE
            for entry in entries:
                frame = StreamEvent.from_entry(entry)
                cursor = frame.id
                yield frame.encode()
                if frame.event in TERMINAL_EVENTS:
                    return


def _id_parts(value: str) -> tuple[int, int]:
    milliseconds, sequence = value.split("-")
    return int(milliseconds), int(sequence)
