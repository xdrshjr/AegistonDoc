from uuid import uuid4

import httpx
from pydantic import BaseModel, ValidationError
from shared_py.auth.security import AuthError
from shared_py.observability.tracing import inject_trace_headers
from shared_py.schemas.docx import (
    DocxApplyOpsRequest,
    DocxApplyOpsResponse,
    DocxExportRequest,
    DocxExportResponse,
    DocxInspectRequest,
    DocxInspectResponse,
)


class SidecarClient:
    def __init__(self, http_client: httpx.AsyncClient, base_url: str, secret: str):
        self._http = http_client
        self._base_url = base_url.rstrip("/")
        self._secret = secret

    async def _call[T: BaseModel](
        self,
        path: str,
        data: BaseModel,
        result: type[T],
        *,
        request_id: str | None,
        traceparent: str | None,
    ) -> T:
        headers = inject_trace_headers()
        if traceparent:
            headers["traceparent"] = traceparent
        headers.update(
            {
                "X-Internal-Secret": self._secret,
                "X-Request-ID": request_id or str(uuid4()),
            }
        )
        try:
            response = await self._http.post(
                f"{self._base_url}/internal/docx/{path}",
                json=data.model_dump(mode="json", exclude_none=True),
                headers=headers,
                timeout=30,
                follow_redirects=False,
            )
            if response.status_code == 422:
                raise AuthError(
                    422, "INVALID_DOCX", "Sidecar could not process the DOCX"
                )
            response.raise_for_status()
            return result.model_validate_json(response.content)
        except httpx.TimeoutException as exc:
            raise AuthError(
                504, "DOCX_SIDECAR_TIMEOUT", "Sidecar request timed out"
            ) from exc
        except (httpx.HTTPError, ValidationError) as exc:
            raise AuthError(
                502, "DOCX_SIDECAR_ERROR", "Sidecar request failed"
            ) from exc

    async def inspect(
        self,
        data: DocxInspectRequest,
        *,
        request_id: str | None = None,
        traceparent: str | None = None,
    ) -> DocxInspectResponse:
        return await self._call(
            "inspect",
            data,
            DocxInspectResponse,
            request_id=request_id,
            traceparent=traceparent,
        )

    async def apply_ops(
        self,
        data: DocxApplyOpsRequest,
        *,
        request_id: str | None = None,
        traceparent: str | None = None,
    ) -> DocxApplyOpsResponse:
        return await self._call(
            "apply-ops",
            data,
            DocxApplyOpsResponse,
            request_id=request_id,
            traceparent=traceparent,
        )

    async def export(
        self,
        data: DocxExportRequest,
        *,
        request_id: str | None = None,
        traceparent: str | None = None,
    ) -> DocxExportResponse:
        return await self._call(
            "export",
            data,
            DocxExportResponse,
            request_id=request_id,
            traceparent=traceparent,
        )
