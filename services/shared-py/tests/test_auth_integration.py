from uuid import uuid4

import pytest
from collab_server.main import create_app as collab_app
from fastapi.testclient import TestClient
from kb_server.main import create_app as kb_app
from shared_py.config import CollabSettings, KbSettings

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
