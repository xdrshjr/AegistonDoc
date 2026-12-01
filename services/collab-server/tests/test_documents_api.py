import asyncio
import json
from base64 import b64encode
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from uuid import UUID

import httpx
import pytest_asyncio
from collab_server.conversion import convert_document
from collab_server.main import create_app
from collab_server.models import Document
from collab_server.sidecar_client import SidecarClient
from shared_py.auth.security import access_token
from shared_py.config import CollabSettings
from shared_py.db.models import AuditLog
from shared_py.db.session import rls_session_scope
from shared_py.storage import ObjectStorage
from sqlalchemy import select

BASE = "/api/v1/documents"


@dataclass(frozen=True)
class DocumentsAPI:
    http: httpx.AsyncClient
    storage: ObjectStorage
    owner: dict[str, str]
    editor: dict[str, str]
    viewer: dict[str, str]


@pytest_asyncio.fixture
async def api(
    collab_db_settings: CollabSettings, workspace, tmp_path: Path
) -> AsyncIterator[DocumentsAPI]:
    config = collab_db_settings.model_copy(
        update={
            "local_storage_dir": tmp_path / "objects",
            "storage_backend": "local",
            "log_dir": tmp_path / "logs",
        }
    )
    app = create_app(config)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client,
    ):
        storage: ObjectStorage = app.state.storage

        async def sidecar(request: httpx.Request) -> httpx.Response:
            assert (
                request.headers["X-Internal-Secret"] == config.internal_sidecar_secret
            )
            assert request.headers["traceparent"].split("-")[1]
            assert request.headers["X-Request-ID"] == "api-docx-test"
            data = json.loads(request.content)
            content = await storage.get_bytes(data["storage_key"])
            if request.url.path.endswith("/inspect"):
                return httpx.Response(
                    200,
                    json={"paragraphs": [{"para_id": "AA000000", "text": "Template"}]},
                )
            assert request.url.path.endswith("/export") and data["return_docx_base64"]
            return httpx.Response(
                200, json={"docx_base64": b64encode(content).decode()}
            )

        def headers(user) -> dict[str, str]:
            return {
                "Authorization": f"Bearer {access_token(config, user)}",
                "X-Workspace-ID": str(workspace.team),
            }

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(sidecar)
        ) as upstream:
            app.state.sidecar_client = SidecarClient(
                upstream, config.docx_sidecar_base_url, config.internal_sidecar_secret
            )
            try:
                yield DocumentsAPI(
                    client,
                    storage,
                    headers(workspace.owner),
                    headers(workspace.editor),
                    headers(workspace.viewer),
                )
            finally:
                keys = [
                    key
                    async for key in app.state.redis.scan_iter(
                        match=f"collab:doc_lease:{workspace.team}:*"
                    )
                ]
                if keys:
                    await app.state.redis.delete(*keys)


async def test_crud_template_and_permissions(api: DocumentsAPI, workspace):
    created = await api.http.post(
        BASE, headers=api.owner, json={"title": "Seed", "doc_kind": "template"}
    )
    assert created.status_code == 201, created.text
    template = created.json()
    assert template["version"] == 1 and template["size_bytes"] > 0
    created = await api.http.post(
        BASE, headers=api.editor, json={"title": "Draft", "template_id": template["id"]}
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    path = f"{BASE}/{draft['id']}"
    assert draft["content_sha256"] == template["content_sha256"]
    assert draft["storage_key"] != template["storage_key"]
    updated = await api.http.patch(
        path, headers=api.editor, json={"title": "Edited", "status": "active"}
    )
    assert updated.status_code == 200 and updated.json()["version"] == 1
    listed = await api.http.get(
        BASE, headers=api.viewer, params={"doc_kind": "document", "status": "active"}
    )
    assert listed.status_code == 200 and [doc["title"] for doc in listed.json()] == [
        "Edited"
    ]
    detail = await api.http.get(path, headers=api.viewer)
    assert detail.status_code == 200 and detail.json()["lease"] is None
    wrong_workspace = {**api.owner, "X-Workspace-ID": str(workspace.private)}
    assert (await api.http.get(path, headers=wrong_workspace)).status_code == 404
    for method, url, body in (
        ("POST", BASE, {"title": "Forbidden"}),
        ("PATCH", path, {"title": "Forbidden"}),
        ("DELETE", path, None),
        ("POST", path + "/upload-url", None),
        ("POST", path + "/upload-complete", {"upload_token": "unused"}),
    ):
        response = await api.http.request(method, url, headers=api.viewer, json=body)
        assert response.status_code == 403, response.text

    assert await api.storage.exists(draft["storage_key"])
    assert (await api.http.post(path + "/lease", headers=api.editor)).status_code == 200
    assert (await api.http.delete(path, headers=api.editor)).status_code == 204
    assert (await api.http.get(path, headers=api.viewer)).status_code == 404
    assert not await api.storage.exists(draft["storage_key"])
    assert await api.storage.exists(template["storage_key"])
    async with workspace.db.session_factory.begin() as session:
        actions = await session.scalars(
            select(AuditLog.action).where(AuditLog.resource_id == draft["id"])
        )
        assert set(actions) == {"document.create", "document.update", "document.delete"}


async def test_presigned_upload_is_versioned_and_replay_safe(
    api: DocumentsAPI, workspace
):
    content = await convert_document(b"# Template", "markdown", "docx", timeout=15)
    result = await api.http.post(
        BASE, headers=api.editor, json={"title": "Upload", "defer_upload": True}
    )
    assert result.status_code == 201 and result.json()["version"] == 0
    doc_id = result.json()["id"]
    path = f"{BASE}/{doc_id}"
    assert (
        await api.http.get(path + "/download-url", headers=api.viewer)
    ).status_code == 404

    async with rls_session_scope(
        workspace.db.session_factory, workspace.editor.id
    ) as session:
        document = await session.get(Document, UUID(doc_id))
        assert document is not None
        document.applied_op_ids = ["previous-op"]

    grant, stale = [
        (await api.http.post(path + "/upload-url", headers=api.editor)).json()
        for _ in range(2)
    ]
    assert grant["method"] == "PUT" and grant["url"] != stale["url"]
    deadline = datetime.fromisoformat(grant["expires_at"]) - datetime.now(UTC)
    assert timedelta(0) < deadline <= timedelta(seconds=300)
    upload = {"upload_token": grant["upload_token"]}
    assert (
        await api.http.post(path + "/upload-complete", headers=api.owner, json=upload)
    ).status_code == 400
    before = await api.http.post(
        path + "/upload-complete", headers=api.editor, json=upload
    )
    assert (
        before.status_code == 409 and before.json()["code"] == "DOCUMENT_UPLOAD_MISSING"
    )
    for target in (grant, stale):
        put = await api.http.put(
            target["url"], headers=target["headers"], content=content
        )
        assert put.status_code == 200, put.text

    concurrent = await asyncio.gather(
        *[
            api.http.post(path + "/upload-complete", headers=api.editor, json=upload)
            for _ in range(2)
        ]
    )
    for completed in concurrent:
        assert completed.status_code == 200, completed.text
        assert completed.json()["version"] == 1
        assert completed.json()["size_bytes"] == len(content)
        assert completed.json()["content_sha256"] == sha256(content).hexdigest()
    stale_response = await api.http.post(
        path + "/upload-complete",
        headers=api.editor,
        json={"upload_token": stale["upload_token"]},
    )
    assert (
        stale_response.status_code == 409
        and stale_response.json()["code"] == "DOCUMENT_VERSION_CONFLICT"
    )
    assert (
        await api.http.put(grant["url"], headers=grant["headers"], content=b"replay")
    ).status_code == 200

    download = await api.http.get(path + "/download-url", headers=api.viewer)
    url = download.json()
    fetched = await api.http.get(url["url"], headers=url["headers"])
    assert fetched.status_code == 200 and fetched.content == content
    assert 'filename="Upload.docx"' in fetched.headers["Content-Disposition"]
    async with rls_session_scope(
        workspace.db.session_factory, workspace.editor.id
    ) as session:
        document = await session.get(Document, UUID(doc_id))
        assert document is not None and document.applied_op_ids == []
        completed_audits = await session.scalars(
            select(AuditLog.id).where(
                AuditLog.resource_id == doc_id,
                AuditLog.action == "document.upload.complete",
            )
        )
        assert len(completed_audits.all()) == 1


async def test_lease_lifecycle_and_ownership(api: DocumentsAPI):
    response = await api.http.post(
        BASE, headers=api.editor, json={"title": "Lease", "defer_upload": True}
    )
    path = f"{BASE}/{response.json()['id']}"
    lease_path = path + "/lease"
    assert (await api.http.get(lease_path, headers=api.viewer)).json() == {
        "lease": None
    }
    assert (await api.http.post(lease_path, headers=api.viewer)).status_code == 403
    assert (
        await api.http.delete(lease_path, headers=api.viewer, params={"force": "true"})
    ).status_code == 403
    assert (
        await api.http.post(lease_path, headers=api.editor, json={"ttl_seconds": 14})
    ).status_code == 422

    started = await api.http.post(
        lease_path, headers=api.editor, json={"ttl_seconds": 15}
    )
    assert started.status_code == 200, started.text
    lease = started.json()
    token = lease["lease_token"]
    public = (await api.http.get(lease_path, headers=api.viewer)).json()["lease"]
    assert (
        public["holder_user_id"] == lease["holder_user_id"]
        and "lease_token" not in public
    )
    owned = {**api.editor, "X-Document-Lease-Token": token}
    assert (await api.http.post(path + "/upload-url", headers=owned)).status_code == 200
    assert (
        await api.http.post(path + "/upload-url", headers=api.owner)
    ).status_code == 409

    conflict = await api.http.post(
        lease_path, headers=api.owner, json={"lease_token": token}
    )
    assert (
        conflict.status_code == 409
        and conflict.json()["code"] == "DOCUMENT_LEASE_CONFLICT"
    )
    assert lease["holder_username"] in conflict.text and token not in conflict.text
    refreshed = await api.http.post(
        lease_path, headers=api.editor, json={"lease_token": token, "ttl_seconds": 60}
    )
    assert refreshed.status_code == 200 and refreshed.json()["lease_token"] == token
    assert refreshed.json()["acquired_at"] == lease["acquired_at"]
    assert refreshed.json()["expires_at"] > lease["expires_at"]
    assert (
        await api.http.delete(lease_path, headers=api.editor, params={"force": "true"})
    ).status_code == 403
    assert (await api.http.delete(lease_path, headers=api.editor)).status_code == 409
    assert (await api.http.delete(lease_path, headers=owned)).status_code == 204
    assert (await api.http.post(lease_path, headers=api.editor)).status_code == 200
    assert (
        await api.http.delete(lease_path, headers=api.owner, params={"force": "true"})
    ).status_code == 204
    assert (await api.http.get(lease_path, headers=api.viewer)).json() == {
        "lease": None
    }


async def test_convert_inspect_and_export(api: DocumentsAPI):
    draft = {
        "source": {"kind": "text", "format": "markdown", "text": "# Template\n\n$x^2$"},
        "target_format": "docx",
    }
    ephemeral = await api.http.post(BASE + "/convert", headers=api.viewer, json=draft)
    assert ephemeral.status_code == 200 and ephemeral.json()["document"] is None
    draft["save_as"] = {"title": "Converted"}
    assert (
        await api.http.post(BASE + "/convert", headers=api.viewer, json=draft)
    ).status_code == 403
    saved = await api.http.post(BASE + "/convert", headers=api.editor, json=draft)
    assert saved.status_code == 200, saved.text
    doc_id = saved.json()["document"]["id"]
    path = f"{BASE}/{doc_id}"
    headers = {**api.viewer, "X-Request-ID": "api-docx-test"}
    inspect = await api.http.get(path + "/inspect", headers=headers)
    assert (
        inspect.status_code == 200
        and inspect.json()["paragraphs"][0]["text"] == "Template"
    )
    normalized = await api.http.post(
        path + "/export", headers=headers, json={"target_format": "docx"}
    )
    assert (
        normalized.status_code == 200
        and normalized.json()["docx_base64"] == saved.json()["docx_base64"]
    )
    latex = await api.http.post(
        path + "/export", headers=headers, json={"target_format": "latex"}
    )
    assert latex.status_code == 200 and "\\section{Template}" in latex.json()["text"]
    markdown = await api.http.post(
        BASE + "/convert",
        headers=api.viewer,
        json={
            "source": {"kind": "stored", "document_id": doc_id},
            "target_format": "markdown",
        },
    )
    assert markdown.status_code == 200 and "# Template" in markdown.json()["text"]
