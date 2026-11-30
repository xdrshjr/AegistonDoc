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
from .storage import (
    InvalidObjectKeyError,
    InvalidPresignSignatureError,
    LocalObjectStorage,
    ObjectNotFoundError,
    ObjectStorage,
    OssObjectStorage,
    PayloadTooLargeError,
    PresignedUrl,
    StorageConfigError,
    StorageError,
    StoredObjectMeta,
    create_object_storage,
    normalize_object_key,
)

__all__ = [
    "CollabSettings",
    "ErrorLogEntry",
    "ErrorLogSink",
    "HealthResponse",
    "InvalidObjectKeyError",
    "InvalidPresignSignatureError",
    "KbSettings",
    "LocalObjectStorage",
    "ObjectNotFoundError",
    "ObjectStorage",
    "ObservabilityMiddleware",
    "OssObjectStorage",
    "PayloadTooLargeError",
    "PresignedUrl",
    "ServiceSettings",
    "StorageConfigError",
    "StorageError",
    "StoredObjectMeta",
    "clear_error_log_sink",
    "configure_logging",
    "configure_observability",
    "configure_tracing",
    "create_object_storage",
    "get_collab_settings",
    "get_current_trace_id",
    "get_kb_settings",
    "inject_trace_headers",
    "normalize_object_key",
    "register_error_log_sink",
]


def hello() -> str:
    return "Hello from shared-py!"
