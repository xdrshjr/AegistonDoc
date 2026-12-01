import json

import httpx
import pytest
from collab_server.sidecar_client import SidecarClient
from shared_py.auth.security import AuthError
from shared_py.schemas.docx import (
    DocxApplyOpsRequest,
    DocxExportRequest,
    DocxInspectRequest,
)

TRACE = "00-0123456789abcdef0123456789abcdef-1234567890abcdef-01"


async def test_sidecar_http_contract_and_context():
    seen = []

    async def respond(request: httpx.Request):
        assert request.method == "POST"
        assert request.headers["X-Internal-Secret"] == "test-secret"
        assert request.headers["X-Request-ID"] == "request-123"
        assert request.headers["traceparent"] == TRACE
        data = json.loads(request.content)
        assert data["storage_key"] == "docs/source.docx"
        seen.append(request.url.path)
        if request.url.path.endswith("/inspect"):
            assert data == {"storage_key": "docs/source.docx"}
            return httpx.Response(
                200, json={"paragraphs": [{"para_id": "AA000000", "text": "Heading"}]}
            )
        if request.url.path.endswith("/apply-ops"):
            assert data["applied_op_ids"] == ["op1"]
            assert data["ops"][0]["op_id"] == "op2"
            return httpx.Response(
                200,
                json={
                    "storage_key": "docs/revised.docx",
                    "sha256": "a" * 64,
                    "size_bytes": 12,
                    "applied_op_ids": ["op2"],
                },
            )
        assert data["return_docx_base64"] is True
        return httpx.Response(200, json={"docx_base64": "UEs="})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
        client = SidecarClient(http, "http://sidecar/", "test-secret")
        context = {"traceparent": TRACE, "request_id": "request-123"}
        source = {"storage_key": "docs/source.docx"}
        inspected = await client.inspect(DocxInspectRequest(**source), **context)
        assert inspected.paragraphs[0].para_id == "AA000000"
        applied = await client.apply_ops(
            DocxApplyOpsRequest.model_validate(
                {
                    **source,
                    "applied_op_ids": ["op1"],
                    "output_storage_key": "docs/revised.docx",
                    "ops": [
                        {
                            "op": "delete_paragraph",
                            "op_id": "op2",
                            "para_id": "AA000000",
                        }
                    ],
                }
            ),
            **context,
        )
        assert applied.applied_op_ids == ["op2"] and applied.size_bytes == 12
        exported = await client.export(
            DocxExportRequest(**source, return_docx_base64=True), **context
        )
        assert exported.docx_base64 == "UEs="
    assert seen == [
        "/internal/docx/inspect",
        "/internal/docx/apply-ops",
        "/internal/docx/export",
    ]


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (200, {"wrong": "shape"}, 502),
        (422, {}, 422),
        (500, {}, 502),
        (307, {}, 502),
    ],
)
async def test_sidecar_rejects_bad_responses(status, body, expected):
    transport = httpx.MockTransport(lambda request: httpx.Response(status, json=body))
    async with httpx.AsyncClient(transport=transport) as http:
        client = SidecarClient(http, "http://sidecar", "secret")
        with pytest.raises(AuthError) as failure:
            await client.inspect(DocxInspectRequest(storage_key="docs/source.docx"))
        assert failure.value.status_code == expected
