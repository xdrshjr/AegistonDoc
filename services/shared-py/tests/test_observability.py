import asyncio
import json
import os
from datetime import date
from pathlib import Path
from typing import Never

import pytest
import structlog
from collab_server.main import create_app
from fastapi import Request
from httpx import ASGITransport, AsyncClient
from kb_server.main import create_app as create_kb_app
from shared_py import (
    CollabSettings,
    ErrorLogEntry,
    KbSettings,
    clear_error_log_sink,
    configure_logging,
    get_current_trace_id,
    inject_trace_headers,
    register_error_log_sink,
)
from shared_py.observability import logging as app_logging


def test_dev_daily_jsonl(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    today = date(2026, 11, 27)

    class Clock:
        @staticmethod
        def today() -> date:
            return today

    def forbid_rename(*args: object) -> Never:
        pytest.fail("daily logs must open their dated path directly")

    monkeypatch.setattr(os, "rename", forbid_rename)
    monkeypatch.setattr(app_logging, "date", Clock)
    configure_logging(CollabSettings(log_dir=tmp_path, phoenix_enabled=False))
    logger = structlog.get_logger("daily")
    logger.info("中文")
    logger.info("追加")
    today = date(2026, 11, 28)
    logger.warning("次日")
    first, second = sorted(tmp_path.glob("*.jsonl"))
    assert first.name == "collab-server-2026-11-27.jsonl"
    assert second.name == "collab-server-2026-11-28.jsonl"
    lines = first.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2 and "中文" in lines[0]
    event = json.loads(lines[0])
    assert event["service"] == "collab-server" and "trace_id" in event
    assert json.loads(second.read_text(encoding="utf-8"))["event"] == "次日"
    assert "追加" in capsys.readouterr().out


def test_production_stdout(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    configure_logging(
        KbSettings(
            app_env="prod",
            log_dir=tmp_path,
            phoenix_enabled=False,
            jwt_secret_key="x" * 32,
            internal_sidecar_secret="production-secret",
        )
    )
    structlog.get_logger("prod").info("中文")
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 1 and "中文" in lines[0]
    assert json.loads(lines[0])["logger"] == "prod"
    assert not list(tmp_path.iterdir())


async def test_error_sink_and_cross_service_trace(tmp_path: Path) -> None:
    entries: list[ErrorLogEntry] = []
    received = asyncio.Event()
    logger = structlog.get_logger("request")

    async def sink(entry: ErrorLogEntry) -> None:
        entries.append(entry)
        logger.error("sink failure")
        if len(entries) == 2:
            received.set()
        raise RuntimeError("persistence unavailable")

    app = create_app(CollabSettings(log_dir=tmp_path, phoenix_enabled=False))
    kb = create_kb_app(KbSettings(log_dir=tmp_path, phoenix_enabled=False))

    @app.get("/broken")
    async def broken(request: Request) -> None:
        request.state.user_id = "user-1"
        async with AsyncClient(
            transport=ASGITransport(app=kb), base_url="http://kb"
        ) as client:
            response = await client.get(
                "/api/v1/healthz", headers=inject_trace_headers(caller_trace="collab")
            )
            assert response.headers["X-Trace-Id"] == get_current_trace_id()
        logger.warning("ignore")
        logger.error("request error")
        raise RuntimeError("route failure")

    register_error_log_sink(sink)
    try:
        async with (
            app.router.lifespan_context(app),
            AsyncClient(
                transport=ASGITransport(app=app), base_url="http://collab"
            ) as client,
        ):
            parent = "00-1123456789abcdef0123456789abcdef-1234567890abcdef-01"
            with pytest.raises(RuntimeError, match="route failure"):
                await client.get("/broken", headers={"traceparent": parent})
            await asyncio.wait_for(received.wait(), timeout=2)
            await asyncio.sleep(0)
    finally:
        clear_error_log_sink()
    assert [entry.message for entry in entries] == [
        "request error",
        "Unhandled request exception",
    ]
    assert all(
        entry.trace_id == parent.split("-")[1]
        and entry.service == "collab-server"
        and entry.request_path == "/broken"
        and entry.user_id == "user-1"
        for entry in entries
    )
    assert (
        entries[1].stack_trace
        and "RuntimeError: route failure" in entries[1].stack_trace
    )

    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://collab",
    ) as client:
        failure = await client.get("/broken", headers={"traceparent": parent})
    assert failure.status_code == 500
    assert failure.headers["X-Trace-Id"] == parent.split("-")[1]
    assert failure.headers["traceparent"].split("-")[1] == parent.split("-")[1]
