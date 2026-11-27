import structlog
from opentelemetry.trace import SpanKind, Tracer
from starlette.datastructures import Headers, MutableHeaders
from starlette.requests import Request
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from structlog.contextvars import bind_contextvars, clear_contextvars, get_contextvars

from shared_py.config import ServiceSettings

from .logging import configure_logging, request_scope, request_settings
from .tracing import configure_tracing, inject_trace_headers, propagator


def configure_observability(settings: ServiceSettings) -> Tracer:
    configure_logging(settings)
    return configure_tracing(settings)


async def traced_server_error(request: Request, exc: Exception) -> PlainTextResponse:
    # Starlette emits uncaught 500 responses outside application middleware.
    return PlainTextResponse(
        "Internal Server Error",
        status_code=500,
        headers=request.scope.get("error_trace_headers"),
    )


class ObservabilityMiddleware:
    def __init__(self, app: ASGIApp, settings: ServiceSettings) -> None:
        self.app = app
        self.settings = settings
        self.tracer: Tracer | None = None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        if self.tracer is None:
            # ASGI transports may dispatch requests without running lifespan.
            state = getattr(scope.get("app"), "state", None)
            tracer = getattr(state, "tracer", None)
            self.tracer = (
                tracer
                if isinstance(tracer, Tracer)
                else configure_observability(self.settings)
            )
        headers = Headers(scope=scope)
        method, path = scope["method"], scope["path"]
        with self.tracer.start_as_current_span(
            method,
            context=propagator.extract(headers),
            kind=SpanKind.SERVER,
            attributes={"http.request.method": method, "url.path": path},
        ) as span:
            context = span.get_span_context()
            trace_id = format(context.trace_id, "032x")
            response_trace = inject_trace_headers()
            previous = get_contextvars()
            clear_contextvars()
            bind_contextvars(
                service=self.settings.service_name,
                trace_id=trace_id,
                span_id=format(context.span_id, "016x"),
                http_method=method,
                request_path=path,
            )
            if user_id := scope.get("user_id") or scope.get("state", {}).get("user_id"):
                bind_contextvars(user_id=user_id)
            if caller := headers.get("X-Caller-Trace"):
                bind_contextvars(caller_trace=caller)
            settings_token = request_settings.set(self.settings)
            scope_token = request_scope.set(scope)

            async def send_with_trace(message: Message) -> None:
                if message["type"] == "http.response.start":
                    outgoing = MutableHeaders(scope=message)
                    outgoing["X-Trace-Id"] = trace_id
                    outgoing["traceparent"] = response_trace["traceparent"]
                    span.set_attribute("http.response.status_code", message["status"])
                await send(message)

            try:
                await self.app(scope, receive, send_with_trace)
            except Exception:
                scope["error_trace_headers"] = {
                    "X-Trace-Id": trace_id,
                    **response_trace,
                }
                structlog.get_logger(__name__).exception("Unhandled request exception")
                raise
            finally:
                request_scope.reset(scope_token)
                request_settings.reset(settings_token)
                clear_contextvars()
                bind_contextvars(**previous)
