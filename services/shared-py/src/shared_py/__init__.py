from .config import (
    CollabSettings,
    KbSettings,
    ServiceSettings,
    get_collab_settings,
    get_kb_settings,
)
from .observability import (
    ErrorLogEntry,
    ErrorLogSink,
    ObservabilityMiddleware,
    clear_error_log_sink,
    configure_logging,
    configure_observability,
    configure_tracing,
    get_current_trace_id,
    inject_trace_headers,
    register_error_log_sink,
)
from .schemas import HealthResponse

__all__ = [
    "CollabSettings",
    "ErrorLogEntry",
    "ErrorLogSink",
    "HealthResponse",
    "KbSettings",
    "ObservabilityMiddleware",
    "ServiceSettings",
    "clear_error_log_sink",
    "configure_logging",
    "configure_observability",
    "configure_tracing",
    "get_collab_settings",
    "get_current_trace_id",
    "get_kb_settings",
    "inject_trace_headers",
    "register_error_log_sink",
]


def hello() -> str:
    return "Hello from shared-py!"
