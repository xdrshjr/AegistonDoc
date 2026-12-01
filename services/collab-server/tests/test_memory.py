from uuid import UUID

import pytest
from collab_server.memory import MemoryService
from langgraph.checkpoint.base import empty_checkpoint
from shared_py.auth.security import AuthError
from shared_py.db.session import rls_session_scope
from sqlalchemy import text

BASE = "/api/v1/memories"


async def test_checkpoint_persistence_and_scope(infrastructure_api):
    api = infrastructure_api
    ws = api.workspace
    owner = api.principal(ws.owner, "ws_owner")
    viewer = api.principal(ws.viewer, "ws_viewer")
    private = api.principal(ws.owner, "ws_owner", ws.private)
    created = await api.client.post(
        "/api/v1/threads", headers=api.headers(ws.owner), json={"title": "Checkpoint"}
    )
    assert created.status_code == 201
    thread_id = UUID(created.json()["id"])

    checkpoint = empty_checkpoint()
    checkpoint["channel_values"] = {"draft": "第 1 节"}
    checkpoint["channel_versions"] = {"draft": "1"}
    saved = await api.memory.save_checkpoint(
        owner, thread_id, checkpoint, {"step": 1}, {"draft": "1"}
    )
    assert saved["configurable"]["thread_id"] == f"{ws.team}:{thread_id}"

    restarted = MemoryService(api.settings.database_url, ws.db.session_factory)
    async with restarted.lifespan():
        restored = await restarted.get_checkpoint(viewer, thread_id)
        assert restored is not None
        assert restored.checkpoint["channel_values"] == checkpoint["channel_values"]
        assert restored.metadata["step"] == 1
        with pytest.raises(AuthError) as missing:
            await restarted.get_checkpoint(private, thread_id)
        assert missing.value.status_code == 404
        with pytest.raises(AuthError) as forbidden:
            await restarted.clear_checkpoints(viewer, thread_id)
        assert forbidden.value.status_code == 403

    await api.memory.clear_checkpoints(owner, thread_id)
    assert await api.memory.get_checkpoint(owner, thread_id) is None

    await api.memory.save_checkpoint(
        owner, thread_id, checkpoint, {"step": 1}, {"draft": "1"}
    )
    deleted = await api.client.delete(
        f"/api/v1/threads/{thread_id}", headers=api.headers(ws.owner)
    )
    assert deleted.status_code == 204, deleted.text
    with pytest.raises(AuthError) as missing:
        await api.memory.get_checkpoint(owner, thread_id)
    assert missing.value.status_code == 404


async def test_workspace_virtual_files(infrastructure_api):
    api = infrastructure_api
    ws = api.workspace
    editor = api.headers(ws.editor)
    viewer = api.headers(ws.viewer)
    private = api.headers(ws.owner, ws.private)
    path = BASE + "/files"

    for name, scope in (
        ("outline.md", "workspace_outline"),
        ("/glossary.md", "glossary"),
    ):
        file = {"path": name, "content_markdown": "# 初稿"}
        assert (
            await api.client.put(path, headers=viewer, json=file)
        ).status_code == 403
        result = await api.client.put(path, headers=editor, json=file)
        assert result.status_code == 200, result.text
        assert result.json()["scope"] == scope
        assert result.json()["path"] == "/" + name.lstrip("/")
        result = await api.client.put(
            path, headers=editor, json=file | {"content_markdown": "# 定稿"}
        )
        assert result.json()["content_markdown"] == "# 定稿"
        params = {"path": name}
        assert (
            await api.client.get(path + "/content", headers=viewer, params=params)
        ).json() == result.json()
        assert (
            await api.client.get(path + "/content", headers=private, params=params)
        ).status_code == 404
        assert (
            await api.client.delete(path, headers=viewer, params=params)
        ).status_code == 403

    for invalid in (
        "../outline.md",
        "/x/../outline.md",
        r"C:\outline.md",
        "//outline.md",
    ):
        result = await api.client.get(
            path + "/content", headers=editor, params={"path": invalid}
        )
        assert result.status_code == 422
    listed = await api.client.get(path, headers=viewer)
    assert [entry["path"] for entry in listed.json()] == ["/glossary.md", "/outline.md"]
    assert (await api.client.get(path, headers=private)).json() == []
    assert (
        await api.client.delete(path, headers=editor, params={"path": "/outline.md"})
    ).status_code == 204
    assert (
        await api.client.get(
            path + "/content", headers=editor, params={"path": "/outline.md"}
        )
    ).status_code == 404


async def test_preferences_store_full_text_and_privacy(infrastructure_api):
    api = infrastructure_api
    ws = api.workspace
    owner = api.headers(ws.owner)
    editor = api.headers(ws.editor)
    viewer = api.headers(ws.viewer)
    principal = api.principal(ws.owner, "ws_owner")
    other = api.principal(ws.editor, "ws_editor")
    path = BASE + "/preferences"

    data = {
        "key": "review-habits",
        "content_markdown": "优先校核信噪比，使用 Bayesian inference。",
    }
    response = await api.client.put(path, headers=owner, json=data)
    assert response.status_code == 200, response.text
    data["content_markdown"] += " 保留术语编号。"
    updated = await api.client.put(path, headers=owner, json=data)
    assert updated.status_code == 200, updated.text
    item = await api.memory.get_preference(principal, data["key"])
    assert item is not None and item.value == {
        "content_markdown": data["content_markdown"]
    }
    assert await api.memory.get_preference(other, data["key"]) is None
    assert (await api.client.put(path, headers=viewer, json=data)).status_code == 403

    for keyword in ("信噪比", "bayesian", "inference", "review-habits"):
        found = await api.client.get(path, headers=owner, params={"q": keyword})
        assert found.status_code == 200, found.text
        assert found.json() == [updated.json()]
    assert (
        await api.client.get(path, headers=owner, params={"q": "辞典"})
    ).json() == []
    assert (
        await api.client.get(path, headers=viewer, params={"q": "信噪比"})
    ).json() == []
    assert (
        await api.client.get(path, headers=api.headers(ws.owner, ws.private))
    ).json() == []

    coworker = await api.client.put(
        path, headers=editor, json=data | {"content_markdown": "个人审校格式"}
    )
    assert coworker.status_code == 200, coworker.text
    assert (await api.client.get(path, headers=editor)).json() == [coworker.json()]
    assert (await api.client.get(path, headers=owner)).json() == [updated.json()]

    # Check database-level privacy independently of the service's owner filters.
    async with rls_session_scope(ws.db.session_factory, ws.editor.id) as session:
        await session.execute(
            text("SELECT set_config('app.memory_workspace_id', :id, true)"),
            {"id": str(ws.team)},
        )
        owners = await session.scalars(
            text(
                "SELECT owner_user_id FROM public.project_memories WHERE scope = 'user_preference'"
            )
        )
        assert owners.all() == [ws.editor.id]
        prefixes = await session.scalars(text("SELECT prefix FROM collab_memory.store"))
        assert prefixes.all() == [f"preferences.{ws.team}.{ws.editor.id}"]
