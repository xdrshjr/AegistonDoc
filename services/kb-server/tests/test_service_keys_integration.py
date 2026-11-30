import asyncio
import os
import socket
from datetime import UTC, datetime, timedelta
from typing import Annotated
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import Depends
from kb_server.m2m_auth import ServiceKeyPrincipal, require_service_api_key
from kb_server.main import create_app
from kb_server.models import ServiceApiKey
from shared_py.auth.security import access_token, token_hash
from shared_py.config import KbSettings
from shared_py.db.models import AuditLog, User
from sqlalchemy import select, update

BASE = "/api/v1/admin/service-keys"
PROBE = "/open/v1/kb/probe"


@pytest.fixture
async def service(kb_database, tmp_path):
    try:
        with socket.create_connection(("127.0.0.1", 6379), timeout=2):
            pass
    except OSError:
        if os.getenv("CI") == "true":
            pytest.skip("Local port 6379 unavailable in CI")
        raise
    settings = KbSettings(
        kb_database_url=kb_database[2],
        log_dir=tmp_path,
        phoenix_enabled=False,
        bootstrap_admin_username="",
        bootstrap_admin_password="",
    )
    assert settings.redis_url.startswith("redis://127.0.0.1:6379/")
    app = create_app(settings)

    @app.get(PROBE)
    async def probe(
        principal: Annotated[
            ServiceKeyPrincipal,
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.retrieve"
                )
            ),
        ],
    ):
        return {"id": principal.key_id, "caller_trace": principal.caller_trace}

    async with app.router.lifespan_context(app):
        sessions = app.state.db.session_factory
        headers = {}
        async with sessions.begin() as session:
            for role in ("kb_admin", "kb_editor", "kb_viewer"):
                user = User(
                    username=uuid4().hex,
                    display_name=role,
                    sys_role=role,
                    password_hash="unused",
                    must_change_password=False,
                )
                session.add(user)
                await session.flush()
                headers[role] = {
                    "Authorization": "Bearer " + access_token(settings, user)
                }
                if role == "kb_admin":
                    admin_id = user.id
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 12345)),
                base_url="http://kb",
            ) as client:
                yield client, headers, sessions
        finally:
            async with sessions() as session:
                ids = await session.scalars(
                    select(ServiceApiKey.id).where(
                        ServiceApiKey.created_by_id == admin_id
                    )
                )
                for key_id in ids:
                    await app.state.redis.delete(f"kb:ratelimit:service_key:{key_id}")


def assert_error(response, status, code):
    assert response.status_code == status, response.text
    assert response.json()["code"] == code


async def issue(client, admin, **changes):
    data = {"name": uuid4().hex, "scopes": ["kb:retrieve"], **changes}
    response = await client.post(BASE, json=data, headers=admin)
    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


async def test_admin_lifecycle(service):
    client, roles, sessions = service
    admin = roles["kb_admin"]
    name = uuid4().hex
    data = {"name": name, "scopes": ["kb:retrieve"]}
    for role in ("kb_editor", "kb_viewer"):
        for method, path, kwargs in (
            ("GET", BASE, {}),
            ("POST", BASE, {"json": data}),
            ("POST", f"{BASE}/{uuid4()}/rotate", {}),
            ("DELETE", f"{BASE}/{uuid4()}", {}),
        ):
            assert_error(
                await client.request(method, path, headers=roles[role], **kwargs),
                403,
                "FORBIDDEN",
            )

    responses = await asyncio.gather(
        *(client.post(BASE, headers=admin, json=data) for _ in range(2))
    )
    created, duplicate = sorted(responses, key=lambda r: r.status_code)
    assert created.status_code == 201 and created.headers["cache-control"] == "no-store"
    assert_error(duplicate, 409, "SERVICE_KEY_NAME_EXISTS")
    receipt = created.json()
    key, raw = receipt["key"], receipt["api_key"]
    path = f"{BASE}/{key['id']}"
    assert raw.startswith(key["key_prefix"] + "_")
    listing = await client.get(BASE, headers=admin, params={"page_size": 1})
    assert listing.json()["items"] == [key]
    assert "key_hash" not in listing.text and raw not in listing.text
    rotated = await client.post(path + "/rotate", headers=admin)
    assert rotated.status_code == 200 and rotated.headers["cache-control"] == "no-store"
    new = rotated.json()
    assert_error(
        await client.get(PROBE, headers={"X-KB-API-Key": raw}), 401, "INVALID_API_KEY"
    )
    headers = {"X-KB-API-Key": new["api_key"]}
    assert (await client.get(PROBE, headers=headers)).status_code == 200
    for _ in range(2):
        assert (await client.delete(path, headers=admin)).status_code == 204
    assert_error(await client.get(PROBE, headers=headers), 401, "API_KEY_REVOKED")
    assert_error(
        await client.post(path + "/rotate", headers=admin), 409, "SERVICE_KEY_REVOKED"
    )
    listing = await client.get(BASE, headers=admin, params={"include_revoked": False})
    assert key["id"] not in {item["id"] for item in listing.json()["items"]}
    for method, suffix in (("DELETE", ""), ("POST", "/rotate")):
        assert_error(
            await client.request(method, f"{BASE}/{uuid4()}{suffix}", headers=admin),
            404,
            "SERVICE_KEY_NOT_FOUND",
        )
    async with sessions() as session:
        logs = (
            await session.scalars(
                select(AuditLog)
                .where(AuditLog.resource_id == key["id"], AuditLog.actor_type == "user")
                .order_by(AuditLog.created_at)
            )
        ).all()
        assert [log.action for log in logs] == [
            "admin.service_key.create",
            "admin.service_key.rotate",
            "admin.service_key.revoke",
        ]
        assert all(
            str(log.actor_user_id) == key["created_by_id"]
            and log.resource_type == "service_api_key"
            for log in logs
        )
        assert logs[0].details == {
            "name": name,
            "key_prefix": key["key_prefix"],
            "scopes": data["scopes"],
            "rate_limit_rpm": 120,
        }
        assert logs[1].details == {
            "old_prefix": key["key_prefix"],
            "new_prefix": new["key"]["key_prefix"],
        }


async def test_m2m_audit_and_rate_limit(service):
    client, roles, sessions = service
    receipt = await issue(
        client, roles["kb_admin"], allowed_ips=["127.0.0.0/8"], rate_limit_rpm=2
    )
    raw, key = receipt["api_key"], receipt["key"]
    trace_id = uuid4().hex
    headers = {
        "X-KB-API-Key": raw,
        "X-Caller-Trace": "  caller  ",
        "traceparent": f"00-{trace_id}-0123456789abcdef-01",
    }
    response = await client.get(PROBE, headers=headers)
    assert response.status_code == 200 and response.json() == {
        "id": key["id"],
        "caller_trace": "caller",
    }
    async with sessions() as session:
        row = await session.get(ServiceApiKey, UUID(key["id"]))
        assert row.last_used_at is not None and row.key_hash == token_hash(raw)
        log = (
            await session.scalars(
                select(AuditLog).where(
                    AuditLog.resource_id == key["id"],
                    AuditLog.actor_type == "service_key",
                )
            )
        ).one()
        assert log.action == "open_api.kb.retrieve" and log.actor_user_id is None
        assert log.trace_id == trace_id and log.ip_address == "127.0.0.1"
        assert log.resource_type == "service_api_key"
        assert log.details == {
            "key_name": key["name"],
            "key_prefix": key["key_prefix"],
            "caller_trace": "caller",
            "path": PROBE,
            "scopes": ["kb:retrieve"],
        }
    assert (await client.get(PROBE, headers=headers)).status_code == 200
    limited = await client.get(PROBE, headers=headers)
    assert_error(limited, 429, "RATE_LIMIT_EXCEEDED")
    assert 1 <= int(limited.headers["Retry-After"]) <= 30
    assert (
        limited.headers["X-RateLimit-Remaining"] == "0"
        and limited.headers["X-RateLimit-Limit"] == "2"
    )


async def test_m2m_denials(service):
    client, roles, sessions = service
    admin = roles["kb_admin"]
    for headers in (
        {},
        {"X-KB-API-Key": "invalid"},
        {"X-KB-API-Key": "kb_live_unknown"},
    ):
        assert_error(await client.get(PROBE, headers=headers), 401, "INVALID_API_KEY")
    for changes, code in (
        ({"scopes": ["kb:qa"]}, "INSUFFICIENT_SCOPE"),
        ({"allowed_ips": ["192.0.2.1"]}, "IP_NOT_ALLOWED"),
    ):
        receipt = await issue(client, admin, **changes)
        headers = {"X-KB-API-Key": receipt["api_key"], "X-Forwarded-For": "192.0.2.1"}
        assert_error(await client.get(PROBE, headers=headers), 403, code)
    receipt = await issue(client, admin)
    headers = {"X-KB-API-Key": receipt["api_key"]}
    assert_error(
        await client.get(PROBE, headers={**headers, "X-Caller-Trace": "caller\ntrace"}),
        400,
        "INVALID_CALLER_TRACE",
    )
    async with sessions.begin() as session:
        await session.execute(
            update(ServiceApiKey)
            .where(ServiceApiKey.id == UUID(receipt["key"]["id"]))
            .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
    assert_error(await client.get(PROBE, headers=headers), 401, "API_KEY_EXPIRED")
