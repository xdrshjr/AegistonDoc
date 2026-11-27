import asyncio
from collections.abc import Awaitable, Callable, Mapping
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime
from typing import Any


@dataclass(frozen=True)
class ErrorLogEntry:
    service: str
    level: str
    logger_name: str
    message: str
    trace_id: str | None
    user_id: str | None
    request_path: str | None
    stack_trace: str | None
    context: dict[str, Any]
    created_at: datetime


type ErrorLogSink = Callable[[ErrorLogEntry], Awaitable[None]]
_sink: ErrorLogSink | None = None
_writing = ContextVar("writing_error_log", default=False)
_tasks: set[asyncio.Task[None]] = set()


def register_error_log_sink(sink: ErrorLogSink) -> None:
    global _sink
    _sink = sink


def clear_error_log_sink() -> None:
    global _sink
    _sink = None


async def _write(sink: ErrorLogSink, entry: ErrorLogEntry) -> None:
    token = _writing.set(True)
    try:
        await sink(entry)
    except Exception:  # noqa: BLE001, S110
        # Persistence failures must never interrupt requests or log recursively.
        pass
    finally:
        _writing.reset(token)


def schedule_error(event: Mapping[str, Any]) -> None:
    if _sink is None or _writing.get():
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    entry = ErrorLogEntry(
        service=event["service"],
        level=event["level"],
        logger_name=event["logger"],
        message=str(event["event"]),
        trace_id=event["trace_id"],
        user_id=event["user_id"],
        request_path=event.get("request_path"),
        stack_trace=event.get("exception"),
        context=dict(event),
        created_at=datetime.fromisoformat(event["timestamp"]),
    )
    task = loop.create_task(_write(_sink, entry))
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
