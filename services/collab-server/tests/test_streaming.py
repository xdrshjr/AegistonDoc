import asyncio
import json
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from collab_server import main
from shared_py import CollabSettings
from shared_py.auth.security import AuthError
from sqlalchemy.ext.asyncio import async_sessionmaker

BASE = "/api/v1/threads"


@pytest.mark.parametrize("heartbeat_ms", [15_000, 60_000])
async def test_blocking_redis_timeout_exceeds_heartbeat(heartbeat_ms, monkeypatch):
    settings = CollabSettings(
        stream_heartbeat_ms=heartbeat_ms,
        redis_url="redis://localhost/0?socket_timeout=5&socket_connect_timeout=2",
        storage_backend="local",
        app_env="dev",
    )
    db = SimpleNamespace(session_factory=async_sessionmaker())
    monkeypatch.setattr(main, "database_lifespan", lambda *_: nullcontext(db))
    monkeypatch.setattr(main, "bootstrap_admin", AsyncMock())
    monkeypatch.setattr(main, "configure_observability", lambda _: None)
    monkeypatch.setattr(main.memory.MemoryService, "lifespan", lambda _: nullcontext())

    app = main.create_app(settings)
    async with app.router.lifespan_context(app):
        broker = app.state.stream_broker
        cache_pool = app.state.redis.connection_pool
        blocking_pool = broker.blocking_cache.connection_pool
        assert broker.cache is app.state.redis
        assert blocking_pool is not cache_pool
        assert broker.heartbeat_ms == heartbeat_ms
        assert blocking_pool.connection_kwargs["socket_timeout"] > heartbeat_ms / 1000
        assert blocking_pool.connection_kwargs["socket_connect_timeout"] == 5
        assert cache_pool.connection_kwargs["socket_timeout"] == 5
        assert cache_pool.connection_kwargs["socket_connect_timeout"] == 2


async def test_thread_crud_and_workspace_permissions(infrastructure_api):
    api = infrastructure_api
    workspace = api.workspace
    owner = api.headers(workspace.owner)
    editor = api.headers(workspace.editor)
    viewer = api.headers(workspace.viewer)
    other = api.headers(workspace.owner, workspace.private)
    outsider = api.headers(workspace.editor, workspace.private)

    document = await api.client.post(
        "/api/v1/documents",
        headers=owner,
        json={"title": "Paper", "defer_upload": True},
    )
    assert document.status_code == 201, document.text
    payload = {
        "title": "Review",
        "document_id": document.json()["id"],
        "agent_mode": "review",
    }
    assert (await api.client.post(BASE, headers=other, json=payload)).status_code == 404
    assert (
        await api.client.post(BASE, headers=viewer, json=payload)
    ).status_code == 403

    created = await api.client.post(BASE, headers=editor, json=payload)
    assert created.status_code == 201, created.text
    thread = created.json()
    path = f"{BASE}/{thread['id']}"
    listed = await api.client.get(
        BASE, headers=viewer, params=payload | {"status": "active"}
    )
    assert [item["id"] for item in listed.json()] == [thread["id"]]
    for params in (
        {"status": "archived"},
        {"agent_mode": "chat"},
        {"document_id": str(uuid4())},
    ):
        assert (await api.client.get(BASE, headers=viewer, params=params)).json() == []
    assert (await api.client.get(path, headers=viewer)).json() == thread
    for endpoint in (path, path + "/stream"):
        assert (await api.client.get(endpoint, headers=other)).status_code == 404
        assert (await api.client.get(endpoint, headers=outsider)).status_code == 403
    assert (
        await api.client.patch(path, headers=viewer, json={"title": "No"})
    ).status_code == 403
    assert (await api.client.delete(path, headers=viewer)).status_code == 403

    thread_id = UUID(thread["id"])
    principal = api.principal(workspace.editor, "ws_editor")
    key = api.broker.key(workspace.team, thread_id)
    await api.broker.publish(principal, thread_id, "metadata", {"run_id": "review"})
    assert await api.broker.cache.exists(key, key + ":start") == 2
    changed = await api.client.patch(
        path, headers=owner, json={"title": "Archived", "status": "archived"}
    )
    assert changed.status_code == 200, changed.text
    assert (
        changed.json()["title"] == "Archived" and changed.json()["status"] == "archived"
    )
    with pytest.raises(AuthError) as archived:
        await api.broker.publish(principal, thread_id, "values", {})
    assert archived.value.status_code == 409
    response = await api.client.delete(path, headers=editor)
    assert response.status_code == 204, response.text
    assert (await api.client.get(path, headers=viewer)).status_code == 404
    assert await api.broker.cache.exists(key, key + ":start") == 0


async def test_redis_replay_and_live_follow(infrastructure_api, monkeypatch):
    api = infrastructure_api
    monkeypatch.setattr(
        api.broker.cache,
        "xread",
        AsyncMock(side_effect=AssertionError("XREAD must use the blocking client")),
    )
    workspace = api.workspace
    writer = api.principal(workspace.owner, "ws_owner")
    viewer = api.principal(workspace.viewer, "ws_viewer")
    viewer_headers = api.headers(workspace.viewer)
    created = await api.client.post(
        BASE, headers=api.headers(workspace.owner), json={"title": "SSE"}
    )
    assert created.status_code == 201
    thread_id = UUID(created.json()["id"])
    detail_url = f"{BASE}/{thread_id}"
    url = detail_url + "/stream"
    assert (await api.client.get(url, headers=viewer_headers)).text == ""

    with pytest.raises(AuthError) as forbidden:
        await api.broker.publish(viewer, thread_id, "custom", {})
    assert forbidden.value.status_code == 403

    metadata = await api.broker.publish(
        writer, thread_id, "metadata", {"run_id": "test"}
    )
    initial = await api.broker.prepare(viewer, thread_id, None)
    first_connection = api.broker.subscribe(viewer, thread_id, initial)
    try:
        assert await anext(first_connection) == metadata.encode()
        assert await asyncio.wait_for(anext(first_connection), 2) == ": keepalive\n\n"
    finally:
        await first_connection.aclose()

    partial = await api.broker.publish(
        writer, thread_id, "messages/partial", ["审校\n内容"]
    )
    updates = await api.broker.publish(writer, thread_id, "updates", {"step": 1})
    replay = await api.broker.prepare(viewer, thread_id, metadata.id)
    frames = api.broker.subscribe(viewer, thread_id, replay)
    try:
        assert (
            await anext(frames)
            == f"id: {partial.id}\nevent: messages/partial\ndata: {json.dumps(['审校\n内容'], ensure_ascii=False)}\n\n"
        )
        assert await anext(frames) == updates.encode()
        assert await asyncio.wait_for(anext(frames), 2) == ": keepalive\n\n"
        waiting = asyncio.create_task(anext(frames))
        await asyncio.sleep(0)
        complete = await api.broker.publish(
            writer, thread_id, "messages/complete", ["审校完成"]
        )
        assert await asyncio.wait_for(waiting, 2) == complete.encode()
        end = await api.broker.publish(writer, thread_id, "end", None)
        assert await anext(frames) == end.encode()
        with pytest.raises(StopAsyncIteration):
            await anext(frames)
    finally:
        await frames.aclose()

    key = api.broker.key(workspace.team, thread_id)
    assert 0 < await api.broker.cache.ttl(key) <= api.broker.ttl_seconds
    assert (await api.client.get(detail_url, headers=viewer_headers)).json()[
        "last_stream_id"
    ] == end.id

    response = await api.client.get(
        url,
        headers={**viewer_headers, "Last-Event-ID": partial.id},
        params={"last_event_id": metadata.id},
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"
    assert response.text == updates.encode() + complete.encode() + end.encode()
    assert (
        await api.client.get(
            url, headers=viewer_headers, params={"last_event_id": complete.id}
        )
    ).text == end.encode()
    assert (
        await api.client.get(
            url, headers=viewer_headers, params={"last_event_id": end.id}
        )
    ).text == ""
    assert (
        await api.client.get(url, headers=viewer_headers, params={"last_event_id": "$"})
    ).status_code == 422
    assert (
        await api.client.get(
            url, headers=viewer_headers, params={"last_event_id": "1-0"}
        )
    ).status_code == 410

    later = await api.broker.publish(writer, thread_id, "metadata", {"run_id": "next"})
    failed = await api.broker.publish(
        writer, thread_id, "error", {"message": "Run failed"}
    )
    assert (
        await api.client.get(url, headers=viewer_headers)
    ).text == later.encode() + failed.encode()
    await api.broker.cache.xtrim(key, maxlen=1, approximate=False)
    assert (
        await api.client.get(
            url, headers=viewer_headers, params={"last_event_id": later.id}
        )
    ).status_code == 410
