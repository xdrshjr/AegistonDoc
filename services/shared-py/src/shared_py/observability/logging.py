import json
import logging
from contextvars import ContextVar
from datetime import date
from functools import cache
from threading import Lock

import structlog
from opentelemetry import trace
from starlette.types import Scope
from structlog.typing import EventDict

from shared_py.config import ServiceSettings

from .errors import schedule_error

request_settings: ContextVar[ServiceSettings | None] = ContextVar(
    "log_settings", default=None
)
request_scope: ContextVar[Scope | None] = ContextVar("log_scope", default=None)
_file_lock = Lock()


class _NamedLogger(structlog.PrintLogger):
    def __init__(self, name: str = "app") -> None:
        super().__init__()
        self.name = name


@cache
def _console() -> structlog.dev.ConsoleRenderer:
    return structlog.dev.ConsoleRenderer(
        colors=True, exception_formatter=structlog.dev.plain_traceback
    )


def configure_logging(settings: ServiceSettings) -> None:

    def render(logger: _NamedLogger, method: str, event: EventDict) -> str:
        config = request_settings.get() or settings
        level = logging.getLevelNamesMapping()[event["level"].upper()]
        if level < logging.getLevelNamesMapping()[config.log_level]:
            raise structlog.DropEvent
        event.setdefault("logger", logger.name)
        event.setdefault("service", config.service_name)
        span = trace.get_current_span().get_span_context()
        if span.is_valid:
            event.update(
                trace_id=format(span.trace_id, "032x"),
                span_id=format(span.span_id, "016x"),
            )
        event.setdefault("trace_id", None)
        event.setdefault("span_id", None)
        scope = request_scope.get() or {}
        event.setdefault(
            "user_id", scope.get("user_id") or scope.get("state", {}).get("user_id")
        )
        if level >= logging.ERROR:
            schedule_error(event)
        line = json.dumps(event, ensure_ascii=False, default=str)
        if config.app_env == "prod":
            return line
        with _file_lock:
            config.log_dir.mkdir(parents=True, exist_ok=True)
            path = (
                config.log_dir
                / f"{config.service_name}-{date.today().isoformat()}.jsonl"
            )
            with path.open("a", encoding="utf-8") as stream:
                stream.write(line + "\n")
        return _console()(logger, method, event)

    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.format_exc_info,
            render,
        ],
        logger_factory=_NamedLogger,
        wrapper_class=structlog.make_filtering_bound_logger(logging.NOTSET),
        cache_logger_on_first_use=False,
    )
