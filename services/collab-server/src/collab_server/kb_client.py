"""Client for the KB service's open retrieval endpoints."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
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
from shared_py.auth.schemas import Page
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
type LibraryDocType = Literal[
    "paper", "datasheet", "manual", "book", "report", "standard", "other"
]


class LibraryDocumentInfo(BaseModel):
    id: UUID
    title: str
    doc_type: str
    authors: list[str] = Field(default_factory=list)
    venue: str = ""
    published_year: int | None = None
    doi: str | None = None
    external_id: str | None = None
    source_url: str = ""
    file_name: str = ""
    mime_type: str = "application/pdf"
    parse_status: str = "pending"
    review_status: str = "approved"
    page_count: int = 0
    version: int = 1
    created_at: datetime
    updated_at: datetime


class LibraryDocumentDetail(LibraryDocumentInfo):
    chunk_count: int = 0
    triple_count: int = 0
    open_conflict_count: int = 0


class LibraryDocumentChunkInfo(BaseModel):
    id: UUID
    document_id: UUID
    chunk_index: int
    content_type: str
    section_path: str = ""
    content: str
    latex_content: str | None = None
    page_no: int = 1
    version: int = 1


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


class DocumentListResult(KBResult):
    items: list[LibraryDocumentInfo] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 20


class DocumentDetailResult(KBResult):
    document: LibraryDocumentDetail | None = None
    not_found: bool = False


class DocumentChunkListResult(KBResult):
    items: list[LibraryDocumentChunkInfo] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 20
    not_found: bool = False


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
        result: type[T],
        *,
        connection: EffectiveConnection,
        request_id: str,
        traceparent: str | None = None,
        method: Literal["GET", "POST"] = "POST",
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        allow_not_found: bool = False,
        parser: Callable[[bytes], T] | None = None,
    ) -> KBExchange[T]:
        headers, trace_id = request_trace(request_id, traceparent)
        start = monotonic()
        status_code = None
        data = None
        reason = connection.unavailable_reason
        if reason is None and connection.api_key is not None:
            headers["X-KB-API-Key"] = connection.api_key.get_secret_value()
            try:
                response = await self.http.request(
                    method,
                    f"{connection.base_url}/open/v1/kb/{endpoint}",
                    params=params,
                    json=body,
                    headers=headers,
                    timeout=connection.timeout_seconds,
                    follow_redirects=False,
                )
                status_code = response.status_code
                if allow_not_found and status_code == 404:
                    data = result.model_validate({"not_found": True})
                else:
                    response.raise_for_status()
                    parse = parser or result.model_validate_json
                    data = parse(response.content)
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

    async def _call[T: KBResult](
        self,
        endpoint: str,
        result: type[T],
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None,
        method: Literal["GET", "POST"] = "POST",
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        allow_not_found: bool = False,
        parser: Callable[[bytes], T] | None = None,
        action: str | None = None,
    ) -> T:
        store = self.connections
        connection = await store.resolve() if store is not None else self.fallback
        exchange = await self._exchange(
            endpoint,
            result,
            connection=connection,
            request_id=request_id,
            traceparent=traceparent,
            method=method,
            params=params,
            body=body,
            allow_not_found=allow_not_found,
            parser=parser,
        )
        if store is not None:
            # Keep the audit outside the agent's workspace transaction.
            async with store.sessions.begin() as session:
                session.add(
                    connection_audit(
                        principal,
                        action or f"kb.open_api.{endpoint.replace('-', '_')}",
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
            RetrieveResult,
            connection=connection,
            request_id=request_id,
            body={"query": "信号处理", "top_k": 1, "use_rerank": False},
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
        doc_types: list[LibraryDocType] | None = None,
        approved_only: bool = False,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> RetrieveResult:
        body: dict[str, Any] = {"query": query, "top_k": top_k}
        if doc_types:
            body["doc_types"] = doc_types
        if approved_only:
            body["approved_only"] = True
        return await self._call(
            "retrieve",
            RetrieveResult,
            body=body,
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
        )

    async def qa(
        self,
        query: str,
        top_k: int,
        *,
        approved_only: bool = False,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> QAResult:
        body: dict[str, Any] = {"query": query, "top_k": top_k}
        if approved_only:
            body["approved_only"] = True
        return await self._call(
            "qa",
            QAResult,
            body=body,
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
        return await self._call(
            "verify-claims",
            VerifyResult,
            body={"claims": [claim.model_dump(exclude_none=True) for claim in claims]},
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
        )

    async def list_documents(
        self,
        q: str | None = None,
        doc_type: LibraryDocType | None = None,
        page: int = 1,
        page_size: int = 20,
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> DocumentListResult:
        params: dict[str, Any] = {"page": page, "page_size": page_size}
        if q is not None:
            params["q"] = q
        if doc_type is not None:
            params["doc_type"] = doc_type
        result = await self._call(
            "documents",
            DocumentListResult,
            method="GET",
            params=params,
            parser=lambda payload: DocumentListResult(
                **Page[LibraryDocumentInfo].model_validate_json(payload).model_dump()
            ),
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
            action="kb.open_api.documents_list",
        )
        return result.model_copy(update={"page": page, "page_size": page_size})

    async def get_document(
        self,
        doc_id: UUID,
        *,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> DocumentDetailResult:
        return await self._call(
            f"documents/{doc_id}",
            DocumentDetailResult,
            method="GET",
            allow_not_found=True,
            parser=lambda payload: DocumentDetailResult(
                document=LibraryDocumentDetail.model_validate_json(payload)
            ),
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
            action="kb.open_api.documents_detail",
        )

    async def list_document_chunks(
        self,
        doc_id: UUID,
        *,
        content_type: str | None = None,
        page_no: int | None = None,
        page: int = 1,
        page_size: int = 20,
        request_id: str,
        traceparent: str | None,
        principal: PrincipalContext | None = None,
    ) -> DocumentChunkListResult:
        params: dict[str, Any] = {"page": page, "page_size": page_size}
        if content_type is not None:
            params["content_type"] = content_type
        if page_no is not None:
            params["page_no"] = page_no
        result = await self._call(
            f"documents/{doc_id}/chunks",
            DocumentChunkListResult,
            method="GET",
            params=params,
            allow_not_found=True,
            parser=lambda payload: DocumentChunkListResult(
                **Page[LibraryDocumentChunkInfo]
                .model_validate_json(payload)
                .model_dump()
            ),
            request_id=request_id,
            traceparent=traceparent,
            principal=principal,
            action="kb.open_api.documents_chunks",
        )
        return result.model_copy(update={"page": page, "page_size": page_size})
