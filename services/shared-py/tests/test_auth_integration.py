import asyncio
import json
from uuid import uuid4

import httpx
import pytest
from collab_server.main import create_app as collab_app
from fastapi import HTTPException
from fastapi.testclient import TestClient
from kb_server.main import create_app as kb_app
from kb_server.models import KB_EMBEDDING_DIM
from shared_py.config import CollabSettings, KbSettings
from shared_py.db.models import AiModelSlot
from sqlalchemy import select

pytestmark = pytest.mark.usefixtures("integration_databases", "local_redis")
PASSWORD = "New-Password-739"


def bearer(token):
    return {"Authorization": "Bearer " + token}


class Api:
    def __init__(self, client):
        self.client = client

    def call(self, method, path, status=200, headers=None, **kwargs):
        r = self.client.request(method, "/api/v1/" + path, headers=headers, **kwargs)
        assert r.status_code == status, (method, path, r.status_code, r.text)
        return r

    def login(self, username, password):
        return self.call(
            "POST", "auth/login", json={"username": username, "password": password}
        )

    def change(self, token, old_password):
        r = self.call(
            "POST",
            "auth/change-password",
            headers=bearer(token),
            json={"old_password": old_password, "new_password": PASSWORD},
        )
        return r.json()["access_token"]

    def user(self, admin, role):
        return self.call(
            "POST",
            "admin/users",
            headers=admin,
            json={"username": uuid4().hex, "display_name": "Test", "sys_role": role},
        ).json()


@pytest.fixture
def service(request, tmp_path):
    collab = request.param == "collab"
    cls = CollabSettings if collab else KbSettings
    config = cls(
        bootstrap_admin_username=uuid4().hex,
        bootstrap_admin_password="First-Password42",
        log_dir=tmp_path,
        phoenix_enabled=False,
    )
    assert config.redis_url.startswith("redis://127.0.0.1:6379/")
    app = collab_app(config) if isinstance(config, CollabSettings) else kb_app(config)
    with TestClient(app) as client:
        api = Api(client)
        token = api.login(
            config.bootstrap_admin_username, config.bootstrap_admin_password
        ).json()["access_token"]
        admin = bearer(api.change(token, config.bootstrap_admin_password))
        yield api, admin, collab


@pytest.mark.parametrize("service", ["collab", "kb"], indirect=True)
def test_account_sessions_and_admin(service):
    api, admin, collab = service
    role = "researcher" if collab else "kb_editor"
    receipt = api.user(admin, role)
    password = receipt["initial_password"]
    username = receipt["user"]["username"]
    uid = receipt["user"]["id"]
    assert len(password) == 12
    first = api.login(username, password)
    assert first.json()["must_change_password"]
    cookie = first.headers["set-cookie"].lower()
    assert all(
        part in cookie
        for part in ("httponly", "path=/api/v1/auth", "samesite=lax", "max-age=604800")
    )
    token = first.json()["access_token"]
    for route in (
        ["auth/me", "admin/users", "workspaces"]
        if collab
        else ["auth/me", "admin/users"]
    ):
        assert (
            api.call("GET", route, 403, headers=bearer(token)).json()["code"]
            == "PASSWORD_CHANGE_REQUIRED"
        )
    refreshed_first = api.call(
        "POST",
        "auth/refresh",
        200,
        headers={"Cookie": "refresh_token=" + first.cookies["refresh_token"]},
    ).json()
    assert refreshed_first["must_change_password"]
    assert (
        api.call(
            "GET", "auth/me", 403, headers=bearer(refreshed_first["access_token"])
        ).json()["code"]
        == "PASSWORD_CHANGE_REQUIRED"
    )
    api.call(
        "POST", "auth/logout", 204, headers=bearer(refreshed_first["access_token"])
    )
    token = api.login(username, password).json()["access_token"]
    token = api.change(token, password)
    current = api.call("GET", "auth/me", headers=bearer(token)).json()
    assert current["sys_role"] == role
    if collab:
        assert [
            (s["ws_type"], s["ws_role"], s["owner_id"]) for s in current["workspaces"]
        ] == [("personal", "ws_owner", uid)]

    def refresh(raw, status):
        return api.call(
            "POST", "auth/refresh", status, headers={"Cookie": "refresh_token=" + raw}
        )

    r1 = api.client.cookies["refresh_token"]
    r2 = refresh(r1, 200).cookies["refresh_token"]
    assert r2 != r1
    replay = refresh(r1, 401)
    assert (
        replay.json()["code"] == "REFRESH_TOKEN_REUSED"
        and "Max-Age=0" in replay.headers["set-cookie"]
    )
    refresh(r2, 401)
    r = api.login(username, PASSWORD)
    token = r.json()["access_token"]
    path = "admin/users/" + uid
    api.call("PATCH", path, headers=admin, json={"status": "disabled"})
    api.call("GET", "auth/me", 401, headers=bearer(token))
    refresh(r.cookies["refresh_token"], 401)
    api.call("PATCH", path, headers=admin, json={"status": "active"})
    reset = api.call("POST", path + "/reset-password", headers=admin).json()
    fresh = api.login(username, reset["initial_password"]).json()
    assert fresh["must_change_password"]
    api.change(fresh["access_token"], reset["initial_password"])
    api.call("GET", "auth/me", 401, headers=bearer(token))
    for index in range(6):
        result = api.call(
            "POST",
            "auth/login",
            401 if index < 4 else 429,
            json={"username": username, "password": "incorrect"},
        )
        if index >= 4:
            assert result.json()["code"] == "LOGIN_RATE_LIMITED"


@pytest.mark.parametrize("service", ["collab"], indirect=True)
def test_workspace_invites_csv_and_audit(service):
    api, admin, _ = service
    me = api.call("GET", "auth/me", headers=admin).json()
    admin_id = me["id"]
    personal = me["workspaces"][0]["id"]
    team = api.call("POST", "workspaces", headers=admin, json={"name": "Team"}).json()[
        "id"
    ]
    owner = {**admin, "X-Workspace-ID": team}
    path = "workspaces/" + team + "/members"
    api.call("DELETE", path + "/" + admin_id, 409, headers=owner)
    invite = api.call(
        "POST",
        "admin/invite-codes",
        headers=admin,
        json={
            "preset_role": "researcher",
            "target_workspace_id": team,
            "target_ws_role": "ws_viewer",
        },
    ).json()
    registration = {
        "username": uuid4().hex,
        "invite_code": invite["code"],
        "password": PASSWORD,
        "display_name": "Member",
    }
    enrolled = api.call("POST", "auth/register-by-invite", json=registration).json()
    api.call(
        "POST",
        "auth/register-by-invite",
        403,
        json={**registration, "username": uuid4().hex},
    )
    token = bearer(enrolled["access_token"])
    uid = enrolled["user"]["id"]
    spaces = api.call("GET", "workspaces", headers=token).json()
    assert len(spaces) == 2 and {s["ws_role"] for s in spaces} == {
        "ws_viewer",
        "ws_owner",
    }
    assert personal not in {s["id"] for s in spaces}
    viewer = {**token, "X-Workspace-ID": team}
    assert {m["user_id"] for m in api.call("GET", path, headers=viewer).json()} == {
        uid,
        admin_id,
    }
    role = {"ws_role": "ws_editor"}
    api.call("PATCH", path + "/" + uid, 403, headers=viewer, json=role)
    api.call("DELETE", path + "/" + uid, 403, headers=viewer)
    api.call("POST", path, 403, headers=viewer, json={**role, "user_id": admin_id})
    for method, suffix in (("GET", ""), ("DELETE", "/" + admin_id)):
        api.call(
            method,
            "workspaces/" + personal + "/members" + suffix,
            403,
            headers={**token, "X-Workspace-ID": personal},
        )
    api.call(
        "POST",
        "workspaces/" + personal + "/members",
        403,
        headers={**admin, "X-Workspace-ID": personal},
        json={**role, "user_id": uid},
    )
    api.call("PATCH", path + "/" + uid, headers=owner, json=role)
    api.call("DELETE", path + "/" + uid, 204, headers=owner)
    api.call("POST", path, headers=owner, json={**role, "user_id": uid})
    api.call(
        "PATCH",
        "admin/users/" + admin_id,
        403,
        headers=admin,
        json={"sys_role": "auditor"},
    )
    api.call("DELETE", "admin/invite-codes/" + invite["id"], 204, headers=admin)
    csv_data = (
        "username,display_name,department,sys_role\n"
        + uuid4().hex
        + ",Audit,Ops,auditor\n"
        + uuid4().hex
        + ",Research,RD,researcher"
    )
    receipts = api.call(
        "POST",
        "admin/users/import-csv",
        headers=admin,
        files={"file": ("users.csv", csv_data.encode("utf-8-sig"), "text/csv")},
    ).json()
    assert len(receipts) == 2 and all(
        len(r["initial_password"]) == 12 for r in receipts
    )
    account = receipts[0]
    first = api.login(account["user"]["username"], account["initial_password"]).json()
    auditor = bearer(api.change(first["access_token"], account["initial_password"]))
    logs = api.call(
        "GET",
        "admin/audit-logs",
        headers=auditor,
        params={"action": "admin.users.import_csv", "actor_user_id": admin_id},
    ).json()
    assert logs["total"] == 1 and logs["items"][0]["trace_id"]
    api.call("GET", "admin/error-logs", headers=auditor, params={"q": "timeout"})
    api.call("POST", "workspaces", 403, headers=auditor, json={"name": "Denied"})
    api.call(
        "POST",
        "admin/users",
        403,
        headers=auditor,
        json={"username": "unused", "display_name": "Denied", "sys_role": "researcher"},
    )


@pytest.mark.parametrize("service", ["collab"], indirect=True)
def test_global_chat_model_follows_slot_changes(service):
    api, admin, _ = service
    base = "admin/model-slots"
    legacy, newer = "agent_main", "global"
    config = {
        "slot_type": "chat",
        "provider": "vllm",
        "base_url": "http://model.test/v1",
        "model_name": "legacy-chat",
    }
    portal = api.client.portal
    hub = api.client.app.state.model_hub

    async def model_name():
        return (await hub.get_chat_model()).model_name

    def put(key, **changes):
        return api.call("PUT", f"{base}/{key}", headers=admin, json=config | changes)

    def delete(key):
        api.call("DELETE", f"{base}/{key}", 204, headers=admin)

    def check_error(status, detail):
        with pytest.raises(HTTPException) as error:
            portal.call(hub.get_chat_model)
        assert (error.value.status_code, error.value.detail) == (status, detail)

    check_error(404, "No global chat model is configured")
    put(legacy)
    assert portal.call(model_name) == "legacy-chat"
    assert portal.call(hub.slot, legacy).enabled  # Populate the named-slot cache.
    put(newer, slot_type="vl", model_name="global-vl")
    assert portal.call(model_name) == "global-vl"
    assert portal.call(hub.slot, newer).slot_type == "vl"

    put(legacy, model_name="updated-chat")
    assert portal.call(model_name) == "updated-chat"
    put(legacy, enabled=False)
    assert portal.call(model_name) == "global-vl"
    delete(newer)
    check_error(409, "All configured chat models are disabled")
    delete(legacy)
    check_error(404, "No global chat model is configured")


@pytest.mark.parametrize("service", ["collab", "kb"], indirect=True)
def test_model_slot_administration(service, monkeypatch):
    api, admin, collab = service
    key = uuid4().hex
    base = "admin/model-slots"
    path = f"{base}/{key}"
    config = {
        "slot_type": "chat" if collab else "embedding",
        "provider": "vllm",
        "base_url": "http://model.test/v1",
        "model_name": "model-one",
        "max_concurrency": 2,
        "extra_config": {} if collab else {"locked": True},
    }
    if not collab:
        invalid = api.call(
            "PUT",
            path,
            422,
            headers=admin,
            json={**config, "extra_config": {"dimensions": 4}},
        )
        assert invalid.json()["detail"] == "Embedding dimensions must be 1024"
    view = api.call(
        "PUT", path, headers=admin, json={**config, "api_key": "mock-secret"}
    ).json()
    assert (
        view["has_api_key"]
        and "api_key" not in view
        and "api_key_encrypted" not in view
    )
    if not collab:
        assert view["extra_config"]["dimensions"] == KB_EMBEDDING_DIM
    portal = api.client.portal
    hub = api.client.app.state.model_hub

    async def check_cache():
        async with hub.sessions.begin() as session:
            row = await session.scalar(
                select(AiModelSlot).where(AiModelSlot.slot_key == key)
            )
            encrypted = row.api_key_encrypted
            assert encrypted and "mock-secret" not in encrypted
            row.timeout_seconds = 42
        assert (await hub.slot(key)).timeout_seconds == 120
        cached = await hub.redis.get(hub.cache_key(key))
        assert b"mock-secret" not in cached
        return encrypted

    portal.call(hub.slot, key)
    encrypted = portal.call(check_cache)
    api.call(
        "PUT",
        path,
        headers=admin,
        json={
            **config,
            "base_url": config["base_url"] + "/",
            "timeout_seconds": 35,
            "api_key": None,
            "extra_config": {},
        },
    )
    assert not portal.call(hub.redis.exists, hub.cache_key(key))
    updated = portal.call(hub.slot, key)
    assert updated.timeout_seconds == 35 and updated.api_key_encrypted == encrypted
    assert hub.endpoint(updated)[1] == "mock-secret"
    if not collab:
        assert updated.extra_config["locked"] is True

    other = api.user(admin, "auditor" if collab else "kb_editor")
    initial = other["initial_password"]
    token = api.login(other["user"]["username"], initial).json()["access_token"]
    headers = bearer(api.change(token, initial))
    listing = api.call("GET", base, 200 if collab else 403, headers=headers)
    assert encrypted not in listing.text and "mock-secret" not in listing.text
    api.call("PUT", path, 403, headers=headers, json=config)
    api.call("POST", base + "/test", 403, headers=headers, json={"slot_key": key})
    api.call("DELETE", path, 403, headers=headers)
    if collab:
        api.call(
            "PUT", path, 422, headers=admin, json={**config, "slot_type": "embedding"}
        )
    else:
        for changes in (
            {"model_name": "other"},
            {"provider": "dashscope"},
            {"base_url": "http://other.test/v1"},
            {"extra_config": {"send_dimensions": False}},
            {"model_name": "other", "extra_config": {"locked": False}},
            {"slot_type": "chat"},
        ):
            response = api.call(
                "PUT", path, 409, headers=admin, json={**config, **changes}
            )
            assert response.json()["detail"] == (
                "Unlock the embedding slot before changing its vector space"
            )
        api.call("DELETE", path, 409, headers=admin)

    active = peak = 0
    fail_once = True
    embedding_inputs = []
    vector = [1.0] + [0.0] * (KB_EMBEDDING_DIM - 1)
    probe_vectors = None
    probe_status = None

    async def respond(request):
        nonlocal active, peak, fail_once
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(0.12)
            if fail_once:
                fail_once = False
                return httpx.Response(503, json={"error": {"message": "mock failure"}})
            if probe_status is not None:
                return httpx.Response(
                    probe_status,
                    json={
                        "error": {
                            "message": "Provider rejected the request for mock-secret"
                            + "!" * 256
                        }
                    },
                )
            if collab:
                result = {
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": "OK"},
                            "finish_reason": "stop",
                        }
                    ]
                }
            else:
                inputs = json.loads(request.content)["input"]
                embedding_inputs.append(inputs)
                vectors = (
                    probe_vectors
                    if probe_vectors is not None
                    else [vector] * len(inputs)
                )
                result = {
                    "data": [
                        {"index": i, "embedding": item}
                        for i, item in enumerate(vectors)
                    ]
                }
            return httpx.Response(
                200,
                headers={"content-type": "application/json"},
                content=json.dumps(
                    {
                        **result,
                        "usage": {
                            "prompt_tokens": 5,
                            "completion_tokens": 1,
                            "total_tokens": 6,
                        },
                    }
                ),
            )
        finally:
            active -= 1

    upstream = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(hub, "upstream", upstream)

    async def concurrent():
        if collab:
            model = await hub.get_chat_model(key)
            invoke = model.ainvoke
        else:
            model = await hub.get_embeddings(key)
            invoke = model.aembed_query
        results = await asyncio.gather(
            *(invoke("ping") for _ in range(4)), return_exceptions=True
        )
        assert sum(isinstance(r, Exception) for r in results) == 1
        assert (
            await hub.redis.zcard(f"model_limit:{hub.settings.service_name}:{key}") == 0
        )

    portal.call(concurrent)
    assert peak == 2
    probe = api.call(
        "POST", base + "/test", headers=admin, json={"slot_key": key}
    ).json()
    assert probe["ok"] and probe["model_name"] == config["model_name"]
    if not collab:
        assert probe["detail"] == "OK · 1024d · batch<=10"
        assert embedding_inputs[-1] == ["ping", "pong"]
    logs = api.call(
        "GET", "admin/audit-logs", headers=admin, params={"action": "model.invoke"}
    ).json()
    invocations = [item for item in logs["items"] if item["resource_id"] == key]
    assert len(invocations) == 5
    probe_log = next(item for item in invocations if item["actor_user_id"])
    assert probe_log["trace_id"] and probe_log["resource_type"] == "ai_model_slot"
    details = probe_log["details"]
    assert [
        details[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens")
    ] == [5, 1, 6]
    assert details["latency_ms"] > 0 and details["provider"] == "vllm"
    if not collab:
        for vectors, reason in (
            ([vector[:2]], "Unexpected embedding count"),
            (
                [vector, vector[:2]],
                "Embedding dimension mismatch: expected 1024, got 2",
            ),
            (
                [vector, [0.0] * KB_EMBEDDING_DIM],
                "Embedding vector must be finite and nonzero",
            ),
            (
                [vector, [float("nan"), *vector[1:]]],
                "Embedding vector must be finite and nonzero",
            ),
        ):
            probe_vectors = vectors
            probe = api.call(
                "POST", base + "/test", headers=admin, json={"slot_key": key}
            ).json()
            assert not probe["ok"] and probe["detail"] == reason

        probe_vectors = None
        for probe_status in (400, 401):
            probe = api.call(
                "POST", base + "/test", headers=admin, json={"slot_key": key}
            ).json()
            assert not probe["ok"]
            assert probe["detail"].startswith(
                f"HTTP {probe_status} · Provider rejected the request for [redacted]"
            )
            assert "mock-secret" not in probe["detail"] and len(probe["detail"]) <= 256
        probe_status = None

        api.call(
            "PUT",
            path,
            headers=admin,
            json={**config, "extra_config": {"batch_size": 1}},
        )
        probe = api.call(
            "POST", base + "/test", headers=admin, json={"slot_key": key}
        ).json()
        assert probe["ok"] and probe["detail"] == "OK · 1024d · batch<=1"
        assert embedding_inputs[-2:] == [["ping"], ["pong"]]

        config["extra_config"] = {"locked": False}
    portal.call(upstream.aclose)
    assert not api.call(
        "PUT", path, headers=admin, json={**config, "api_key": ""}
    ).json()["has_api_key"]
    portal.call(hub.slot, key)
    api.call("DELETE", path, 204, headers=admin)
    assert not portal.call(hub.redis.exists, hub.cache_key(key))
    api.call("POST", base + "/test", 404, headers=admin, json={"slot_key": key})
