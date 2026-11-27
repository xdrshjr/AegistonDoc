import re
from pathlib import Path

import pytest
from collab_server.main import create_app
from httpx import ASGITransport, AsyncClient
from shared_py import CollabSettings


@pytest.mark.parametrize(
    "parent", [None, "00-0123456789abcdef0123456789abcdef-1234567890abcdef-01"]
)
async def test_collab_healthz(tmp_path: Path, parent: str | None) -> None:
    app = create_app(CollabSettings(log_dir=tmp_path, phoenix_enabled=False))
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(
            "/api/v1/healthz", headers={"traceparent": parent} if parent else {}
        )

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "collab-server",
        "version": app.version,
    }
    trace_id = response.headers["X-Trace-Id"]
    assert re.fullmatch("[0-9a-f]{32}", trace_id) and int(trace_id, 16)
    version, propagated_id, span_id, flags = response.headers["traceparent"].split("-")
    assert version == "00" and re.fullmatch("[0-9a-f]{2}", flags)
    assert propagated_id == trace_id
    assert re.fullmatch("[0-9a-f]{16}", span_id) and int(span_id, 16)
    if parent:
        assert trace_id == parent.split("-")[1]
        assert span_id != parent.split("-")[2]
