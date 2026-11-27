from collections.abc import MutableMapping
from threading import Lock

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from shared_py.config import ServiceSettings

propagator = TraceContextTextMapPropagator()
_providers: dict[tuple[str, str | None], TracerProvider] = {}
_lock = Lock()


def configure_tracing(settings: ServiceSettings) -> trace.Tracer:
    endpoint = settings.phoenix_collector_endpoint if settings.phoenix_enabled else None
    key = (settings.service_name, endpoint)
    with _lock:
        if key not in _providers:
            from openinference.instrumentation.langchain import LangChainInstrumentor

            provider = TracerProvider(
                resource=Resource.create({"service.name": settings.service_name})
            )
            if endpoint is not None:
                from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
                    OTLPSpanExporter,
                )
                from opentelemetry.sdk.trace.export import BatchSpanProcessor

                provider.add_span_processor(
                    BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint))
                )
            if not _providers:
                trace.set_tracer_provider(provider)
                instrumentor = LangChainInstrumentor()
                if not instrumentor.is_instrumented_by_opentelemetry:
                    instrumentor.instrument(tracer_provider=provider)
            _providers[key] = provider
        return _providers[key].get_tracer(settings.service_name)


def get_current_trace_id() -> str | None:
    span = trace.get_current_span().get_span_context()
    return format(span.trace_id, "032x") if span.is_valid else None


def inject_trace_headers(
    headers: MutableMapping[str, str] | None = None, *, caller_trace: str | None = None
) -> dict[str, str]:
    carrier = headers if headers is not None else {}
    for key in list(carrier):
        if key.lower() in {"traceparent", "tracestate"} or (
            caller_trace is not None and key.lower() == "x-caller-trace"
        ):
            del carrier[key]
    propagator.inject(carrier)
    if caller_trace is not None:
        carrier["X-Caller-Trace"] = caller_trace
    return dict(carrier)
