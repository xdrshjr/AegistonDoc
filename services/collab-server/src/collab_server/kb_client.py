"""Client for the KB service's open retrieval endpoints."""

from dataclasses import dataclass
from time import monotonic
from typing import Annotated, Any, Literal, Self
from uuid import UUID, uuid4

import httpx
from opentelemetry.trace import get_current_span
from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    StringConstraints,
    ValidationError,
    model_validator,
)
from shared_py.auth.dependencies import PrincipalContext
from shared_py.observability.tracing import inject_trace_headers, propagator
from shared_py.schemas.stream import CitationItem, ClaimVerdict

from .kb_connection import (
    EffectiveConnection,
    KBConnectionStore,
    KBProbeResult,
    connection_audit,
)

QueryText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)
]


class ClaimInput(BaseModel):
    claim_id: str = Field(min_length=1, max_length=64)
    text: QueryText
    subject_name: str | None = None
    object_name: str | None = None
    claimed_value: str | None = None
    claimed_unit: str | None = None


class ClaimConflictSide(BaseModel):
    triple_id: UUID
    document_id: UUID
    document_title: str
    chunk_id: UUID | None
    page_no: int
    bbox: list[float] | None
    value: str
    unit: str | None
    condition: str


class ClaimConflict(BaseModel):
    conflict_id: UUID | None = None
    metric_key: str
    subject_name: str
    predicate: str
    object_name: str
    severity: Literal["low", "medium", "high"]
    resolution_status: str = "open"
    side_a: ClaimConflictSide
    side_b: ClaimConflictSide
    summary: str


class ClaimResult(BaseModel):
    claim_id: str
    text: str
    verdict: ClaimVerdict
    confidence: float = Field(ge=0.0, le=1.0)
    explanation: str
    supporting_citations: list[CitationItem]
    contradicting_citations: list[CitationItem]
    conflicts: list[ClaimConflict]


class KBResult(BaseModel):
    degraded: bool = False
    reason: str | None = None


class RetrievedChunk(CitationItem):
    model_config = ConfigDict(extra="allow")

    index: int = 0
    quote: str = Field(validation_alias=AliasChoices("content", "quote"))


class RetrieveResult(KBResult):
    items: list[RetrievedChunk] = Field(default_factory=list)
    channel_status: dict[str, str] = Field(default_factory=dict)


class QAResult(KBResult):
    answer: str = ""
    citations: list[CitationItem] = Field(default_factory=list)


class VerifyResult(KBResult):
    results: list[ClaimResult] = Field(default_factory=list)
    latency_ms: float | None = None

    @model_validator(mode="after")
    def require_wire_payload(self) -> Self:
        if not self.degraded and (
            self.latency_ms is None or "results" not in self.model_fields_set
        ):
            raise ValueError("KB claim verification response is incomplete")
        return self


@dataclass(frozen=True)
class KBExchange[T: KBResult]:
    result: T
    status_code: int | None
    caller_trace: str
    trace_id: str
    latency_ms: int


def request_trace(
    request_id: str, traceparent: str | None
) -> tuple[dict[str, str], str]:
    caller = request_id.strip()[:128]
    if not caller.isascii() or not caller.isprintable():
        caller = str(uuid4())
    headers = inject_trace_headers(caller_trace=caller)
    if (
        traceparent
        and traceparent != headers.get("traceparent")
        and get_current_span(propagator.extract({"traceparent": traceparent}))
        .get_span_context()
        .is_valid
    ):
        headers["traceparent"] = traceparent
        headers.pop("tracestate", None)
    if not (parent := headers.get("traceparent")):
        parent = headers["traceparent"] = f"00-{uuid4().hex}-{uuid4().hex[-16:]}-01"
    return headers, parent.split("-")[1]


class KBClient:
    def __init__(
        self,
        http: httpx.AsyncClient,
        base_url: str = "",
        api_key: str = "",
        *,
        connections: KBConnectionStore | None = None,
    ):
        self.http = http
        self.connections = connections
        self.fallback = EffectiveConnection(
            source="env" if base_url and api_key else "unconfigured",
            base_url=base_url.rstrip("/"),
            key_prefix=None,
            api_key=SecretStr(api_key) if api_key else None,
        )

    async def _exchange[T: KBResult](
        self,
        endpoint: str,
        body: dict[str, Any],
        result: type[T],
        *,
        connection: EffectiveConnection,
        request_id: str,
        traceparent: str | None = None,
    ) -> KBExchange[T]:
        headers, trace_id = request_trace(request_id, traceparent)
        start = monotonic()
        status_code = None
        data = None
        reason = connection.unavailable_reason
        if reason is None and connection.api_key is not None:
            headers["X-KB-API-Key"] = connection.api_key.get_secret_value()
            try:
                response = await self.http.post(
                    f"{connection.base_url}/open/v1/kb/{endpoint}",
                    json=body,
                    headers=headers,
                    timeout=connection.timeout_seconds,
                    follow_redirects=False,
                )
                status_code = response.status_code
                response.raise_for_status()
                data = result.model_validate_json(response.content)
            except httpx.HTTPStatusError:
                reason = f"KB returned HTTP {status_code}"
            except httpx.TimeoutException:
                reason = "KB request timed out"
            except (httpx.HTTPError, httpx.InvalidURL, UnicodeError):
                reason = "KB service is unavailable"
            except ValidationError:
                reason = "KB response did not match its contract"
        if data is None:
            data = result(
                degraded=True, reason=reason or "KB connection is not configured"
            )
        return KBExchange(
            data,
            status_code,
            headers["X-Caller-Trace"],
            trace_id,
            round((monotonic() - start) * 1000),
        )

    async def _post[T: KBResult](
        self,
        endpoint: str,
        body: dict[str, Any],
        result: type[T],
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None,
    ) -> T:
        store = self.connections
        connection = await store.resolve() if store is not None else self.fallback
        exchange = await self._exchange(
            endpoint,
            body,
            result,
            connection=connection,
            request_id=request_id,
            traceparent=traceparent,
        )
        if store is not None:
            # Keep the audit outside the agent's workspace transaction.
            async with store.sessions.begin() as session:
                session.add(
                    connection_audit(
                        principal,
                        f"kb.open_api.{endpoint.replace('-', '_')}",
                        exchange.trace_id,
                        caller_trace=exchange.caller_trace,
                        endpoint=f"/open/v1/kb/{endpoint}",
                        status=exchange.status_code,
                        degraded=exchange.result.degraded,
                        latency_ms=exchange.latency_ms,
                    )
                )
        return exchange.result

    async def probe(
        self, connection: EffectiveConnection, *, request_id: str
    ) -> KBProbeResult:
        exchange = await self._exchange(
            "retrieve",
            {"query": "信号处理", "top_k": 1, "use_rerank": False},
            RetrieveResult,
            connection=connection,
            request_id=request_id,
        )
        reason = exchange.result.reason
        if not exchange.result.degraded and not {"items", "channel_status"}.issubset(
            exchange.result.model_fields_set
        ):
            reason = "KB response did not match its contract"
        return KBProbeResult(
            ok=reason is None,
            detail=reason or "KB retrieval endpoint is reachable",
            status_code=exchange.status_code,
            latency_ms=exchange.latency_ms,
            channel_status={
                name: status
                for name, status in exchange.result.channel_status.items()
                if name in {"keyword", "vector", "graph"}
                and status in {"ok", "disabled", "unconfigured", "error"}
            },
            caller_trace=exchange.caller_trace,
            trace_id=exchange.trace_id,
        )

    async def retrieve(
        self,
        query: str,
        top_k: int,
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> RetrieveResult:
        return await self._post(
            "retrieve",
            {"query": query, "top_k": top_k},
            RetrieveResult,
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
        )

    async def qa(
        self,
        query: str,
        top_k: int,
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> QAResult:
        return await self._post(
            "qa",
            {"query": query, "top_k": top_k},
            QAResult,
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
        )

    async def verify_claims(
        self,
        claims: list[ClaimInput],
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> VerifyResult:
        return await self._post(
            "verify-claims",
            {"claims": [claim.model_dump(exclude_none=True) for claim in claims]},
            VerifyResult,
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
        )
