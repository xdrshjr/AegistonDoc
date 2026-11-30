import asyncio
import hashlib
import hmac
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

import httpx
import pytest
from fastapi import FastAPI
from shared_py import (
    InvalidObjectKeyError,
    KbSettings,
    LocalObjectStorage,
    ObjectNotFoundError,
    OssObjectStorage,
    StorageConfigError,
    create_object_storage,
    normalize_object_key,
)
from shared_py.storage_routes import local_storage_router

KEY = "kb/论文/2026/ad9361.pdf"
NOW = datetime(2026, 11, 30, 10, 20, 30, tzinfo=UTC)


@pytest.mark.parametrize(
    "key",
    [
        "",
        "../x",
        "kb/../x",
        "/etc/passwd",
        "a\\b",
        "C:foo",
        ".meta/x",
        "kb/.secret",
        "a//b",
        "a/",
        "a/./b",
        "x\0",
        "abc\n",
        "a" * 513,
        "NUL.txt",
        "x:ads",
        "alias.",
    ],
)
def test_invalid_keys(key):
    with pytest.raises(InvalidObjectKeyError):
        normalize_object_key(key)


async def test_local_lifecycle(tmp_path):
    root = tmp_path / "bucket"
    store = LocalObjectStorage(root, "secret")
    assert normalize_object_key(KEY) == KEY
    assert await store.head(KEY) is None
    assert not await store.delete(KEY)
    with pytest.raises(ObjectNotFoundError):
        await store.get_bytes(KEY)
    assert not root.exists()
    data = b"%PDF-1"
    digest = hashlib.sha256(data).hexdigest()
    meta = await store.put_bytes(KEY, data, content_type="application/pdf")
    assert (meta.sha256, meta.etag, meta.size_bytes, meta.content_type) == (
        digest,
        digest,
        len(data),
        "application/pdf",
    )
    sidecar = root / ".meta" / (hashlib.sha256(KEY.encode()).hexdigest() + ".json")
    assert type(meta).model_validate_json(sidecar.read_bytes()) == meta
    assert (root / KEY).read_bytes() == await store.get_bytes(KEY) == data
    assert await store.exists(KEY)
    other = LocalObjectStorage(root, "secret")

    async def replace_and_read(i):
        await other.put_bytes(KEY, bytes([i]) * 65536)
        current, body = await store.read_object(KEY)
        assert current.sha256 == hashlib.sha256(body).hexdigest()
        assert body == body[:1] * 65536

    await asyncio.gather(*(replace_and_read(i) for i in range(4)))
    assert await store.delete(KEY)
    assert not sidecar.exists() and not (root / KEY).exists()
    assert not await store.exists(KEY)


@pytest.mark.parametrize("expiry", [0, -1, 3601])
def test_expiry_bounds(tmp_path, expiry):
    with pytest.raises(StorageConfigError):
        LocalObjectStorage(tmp_path, "secret").presign_get(KEY, expires_in=expiry)


def oss_settings(**kwargs):
    return KbSettings.model_validate(
        {
            "storage_backend": "oss",
            "oss_bucket": "papers",
            "oss_access_key_id": "test-id",
            "oss_access_key_secret": "test-secret",
            "oss_region": "cn-hangzhou",
            "oss_endpoint": "https://oss.test",
        }
        | kwargs
    )


async def test_signed_routes(tmp_path, monkeypatch):
    clock = NOW
    monkeypatch.setattr("shared_py.storage._now", lambda: clock)
    app = FastAPI()
    app.include_router(local_storage_router())
    store = LocalObjectStorage(tmp_path, "secret")
    app.state.storage = store
    put = store.presign_put(KEY, max_size_bytes=4, content_type="application/pdf")
    get = store.presign_get(KEY, download_filename="射频.pdf")
    assert get.expires_at == NOW + timedelta(seconds=900)
    assert put.headers == {"Content-Type": "application/pdf"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://local"
    ) as client:
        assert (await client.get(get.url)).status_code == 404
        assert (
            await client.put(
                put.url,
                content=b"data",
                headers={"Content-Type": "application/pdf; charset=utf-8"},
            )
        ).status_code == 200
        result = await client.get(get.url)
        assert result.content == b"data" and result.status_code == 200
        assert result.headers["content-type"] == "application/pdf"
        assert result.headers["etag"] == '"' + hashlib.sha256(b"data").hexdigest() + '"'
        assert result.headers["cache-control"] == "private, no-store"
        assert result.headers["x-content-type-options"] == "nosniff"
        assert (
            result.headers["content-disposition"]
            == f"attachment; filename=\"__.pdf\"; filename*=UTF-8''{quote('射频.pdf')}"
        )
        for url in [
            put.url.replace("ad9361", "other"),
            put.url.replace("exp=", "exp=1"),
            put.url.replace("max_bytes=4", "max_bytes=5"),
            put.url + "&max_bytes=6",
            get.url,
        ]:
            assert (await client.put(url, headers=put.headers)).status_code == 403
        assert (
            await client.get(get.url.replace("filename=", "filename=X"))
        ).status_code == 403
        assert (
            await client.put(put.url, headers={"Content-Type": "text/plain"})
        ).status_code == 403

        async def oversized():
            yield b"123"
            yield b"45"
            pytest.fail("Read past signed limit")

        assert (
            await client.put(put.url, headers=put.headers, content=oversized())
        ).status_code == 413
        assert (await client.get(get.url)).content == b"data"
        clock = get.expires_at
        assert (await client.get(get.url)).status_code == 403
        app.state.storage = create_object_storage(oss_settings())
        assert (await client.get(get.url)).status_code == 404
        assert (await client.put(put.url)).status_code == 404


@pytest.mark.parametrize(
    "field",
    [
        "oss_bucket",
        "oss_access_key_id",
        "oss_access_key_secret",
        "oss_region",
        "oss_endpoint",
    ],
)
def test_oss_missing_config(field):
    with pytest.raises(StorageConfigError, match=field):
        create_object_storage(oss_settings(**{field: " "}))


def reference_signature(method, query, header_lines):
    # Fixed bucket, timestamp and scope, independent of the adapter's canonicalizer.
    canonical = f"{method}\n/papers/{quote(KEY)}\n{query}\n{header_lines}\n\nhost\nUNSIGNED-PAYLOAD"
    key = b"aliyun_v4test-secret"
    for label in [b"20261130", b"cn-hangzhou", b"oss", b"aliyun_v4_request"]:
        key = hmac.new(key, label, hashlib.sha256).digest()
    message = (
        "OSS4-HMAC-SHA256\n20261130T102030Z\n20261130/cn-hangzhou/oss/aliyun_v4_request\n"
        + hashlib.sha256(canonical.encode()).hexdigest()
    )
    return hmac.new(key, message.encode(), hashlib.sha256).hexdigest()


async def test_oss_requests(monkeypatch):
    monkeypatch.setattr("shared_py.storage._now", lambda: NOW)
    payload = b"pdf"
    digest = hashlib.sha256(payload).hexdigest()
    exists = False
    calls = []

    def endpoint(request: httpx.Request):
        nonlocal exists
        method = request.method
        calls.append(method)
        assert str(request.url) == f"https://papers.oss.test/{quote(KEY)}"
        lines = "host:papers.oss.test\nx-oss-content-sha256:UNSIGNED-PAYLOAD\nx-oss-date:20261130T102030Z"
        assert request.headers["x-oss-date"] == "20261130T102030Z"
        assert request.headers["x-oss-content-sha256"] == "UNSIGNED-PAYLOAD"
        if method == "PUT":
            exists = True
            assert request.content == payload
            assert request.headers["x-oss-meta-sha256"] == digest
            lines = (
                "content-type:application/pdf\n"
                + lines
                + "\nx-oss-meta-sha256:"
                + digest
            )
        signature = reference_signature(method, "", lines)
        assert (
            request.headers["Authorization"]
            == "OSS4-HMAC-SHA256 Credential=test-id/20261130/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=host,Signature="
            + signature
        )
        if not exists:
            return httpx.Response(404)
        if method == "DELETE":
            exists = False
            return httpx.Response(204)
        return httpx.Response(
            200,
            headers={
                "etag": '"example"',
                "content-length": "3",
                "content-type": "application/pdf",
                "last-modified": "Mon, 30 Nov 2026 10:20:30 GMT",
                "x-oss-meta-sha256": digest,
            },
            content=payload if method == "GET" else b"",
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(endpoint)) as client:
        store = create_object_storage(oss_settings(), http_client=client)
        meta = await store.put_bytes(KEY, payload, content_type="application/pdf")
        assert meta == await store.head(KEY)
        assert await store.get_bytes(KEY) == payload
        assert await store.delete(KEY)
        assert await store.head(KEY) is None
        assert not await store.delete(KEY)
        with pytest.raises(ObjectNotFoundError):
            await store.get_bytes(KEY)
        assert calls == ["PUT", "HEAD", "GET", "HEAD", "DELETE", "HEAD", "HEAD", "GET"]


@pytest.mark.parametrize("method", ["GET", "PUT"])
def test_oss_presign(method, monkeypatch):
    monkeypatch.setattr("shared_py.storage._now", lambda: NOW)
    store = OssObjectStorage(oss_settings(oss_endpoint="https://papers.oss.test/"))
    fields = "x-oss-additional-headers=host&x-oss-credential=test-id%2F20261130%2Fcn-hangzhou%2Foss%2Faliyun_v4_request&x-oss-date=20261130T102030Z&x-oss-expires=60&x-oss-signature-version=OSS4-HMAC-SHA256"
    headers = "host:papers.oss.test"
    if method == "PUT":
        signed = store.presign_put(KEY, expires_in=60, content_type="application/pdf")
        headers = "content-type:application/pdf\n" + headers
        assert signed.headers == {"Content-Type": "application/pdf"}
    else:
        signed = store.presign_get(
            KEY,
            expires_in=60,
            content_type="application/pdf",
            download_filename="doc.pdf",
        )
        fields = (
            "response-content-disposition=attachment%3B%20filename%3D%22doc.pdf%22%3B%20filename%2A%3DUTF-8%27%27doc.pdf&response-content-type=application%2Fpdf&"
            + fields
        )
        assert signed.headers == {}
    signature = reference_signature(method, fields, headers)
    assert (
        signed.url
        == f"https://papers.oss.test/{quote(KEY)}?{fields}&x-oss-signature={signature}"
    )
    assert signed.expires_at == NOW + timedelta(seconds=60)
    with pytest.raises(StorageConfigError, match="maximum upload size"):
        store.presign_put(KEY, max_size_bytes=4)
