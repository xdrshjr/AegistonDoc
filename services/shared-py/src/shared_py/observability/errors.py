import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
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
_defaults: dict[str, ErrorLogSink] = {}
_tasks: dict[asyncio.Task[None], ErrorLogSink] = {}


@asynccontextmanager
async def default_error_log_sink(
    service: str, sink: ErrorLogSink
) -> AsyncGenerator[None]:
    if _sink is not None:
        yield
        return
    _defaults[service] = sink
    try:
        yield
    finally:
        if _defaults.get(service) is sink:
            del _defaults[service]
        await asyncio.gather(*(task for task, owner in _tasks.items() if owner is sink))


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
    sink = _sink or _defaults.get(event["service"])
    if sink is None or _writing.get():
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
    task = loop.create_task(_write(sink, entry))
    _tasks[task] = sink
    task.add_done_callback(_tasks.__delitem__)
