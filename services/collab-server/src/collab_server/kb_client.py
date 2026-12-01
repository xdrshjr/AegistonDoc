"""Client for the KB service's open retrieval endpoints."""

from typing import Annotated, Any

import httpx
from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
)
from shared_py.observability.tracing import inject_trace_headers
from shared_py.schemas.stream import CitationItem, ClaimVerdict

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


class ClaimResult(BaseModel):
    claim_id: str
    text: str
    verdict: ClaimVerdict
    explanation: str
    supporting_citations: list[CitationItem]
    contradicting_citations: list[CitationItem]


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


class KBClient:
    def __init__(self, http: httpx.AsyncClient, base_url: str, api_key: str):
        self.http = http
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    async def _post[T: KBResult](
        self,
        endpoint: str,
        body: dict[str, Any],
        result: type[T],
        *,
        request_id: str,
        traceparent: str | None,
    ) -> T:
        if not self.api_key:
            return result(degraded=True, reason="KB API key is not configured")
        headers = inject_trace_headers()
        if traceparent:
            headers["traceparent"] = traceparent
        headers.update({"X-KB-API-Key": self.api_key, "X-Caller-Trace": request_id})
        try:
            response = await self.http.post(
                f"{self.base_url}/open/v1/kb/{endpoint}",
                json=body,
                headers=headers,
                timeout=20,
                follow_redirects=False,
            )
            response.raise_for_status()
            return result.model_validate_json(response.content)
        except httpx.HTTPStatusError as exc:
            reason = f"KB returned HTTP {exc.response.status_code}"
        except (httpx.HTTPError, httpx.InvalidURL):
            reason = "KB service is unavailable"
        except ValidationError:
            reason = "KB response did not match its contract"
        return result(degraded=True, reason=reason)

    async def retrieve(
        self, query: str, top_k: int, *, request_id: str, traceparent: str | None
    ) -> RetrieveResult:
        return await self._post(
            "retrieve",
            {"query": query, "top_k": top_k},
            RetrieveResult,
            request_id=request_id,
            traceparent=traceparent,
        )

    async def qa(
        self, query: str, top_k: int, *, request_id: str, traceparent: str | None
    ) -> QAResult:
        return await self._post(
            "qa",
            {"query": query, "top_k": top_k},
            QAResult,
            request_id=request_id,
            traceparent=traceparent,
        )

    async def verify_claims(
        self,
        claims: list[ClaimInput],
        *,
        request_id: str,
        traceparent: str | None,
    ) -> VerifyResult:
        return await self._post(
            "verify-claims",
            {"claims": [claim.model_dump(exclude_none=True) for claim in claims]},
            VerifyResult,
            request_id=request_id,
            traceparent=traceparent,
        )
