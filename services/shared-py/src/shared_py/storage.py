import asyncio
import hashlib
import hmac
import json
import os
import re
import tempfile
from abc import ABC, abstractmethod
from collections.abc import Generator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path, PureWindowsPath
from typing import Literal
from urllib.parse import quote, urlencode, urlsplit

import httpx
from pydantic import BaseModel, Field

from .config import ServiceSettings

Method = Literal["GET", "PUT"]
BINARY = "application/octet-stream"
V4 = "OSS4-HMAC-SHA256"


class StorageError(Exception):
    status_code = 502
    code = "storage_error"

    def __init__(self, message: str = "Storage operation failed"):
        super().__init__(message)
        self.message = message


class InvalidObjectKeyError(StorageError):
    status_code = 400
    code = "invalid_object_key"


class ObjectNotFoundError(StorageError):
    status_code = 404
    code = "object_not_found"


class InvalidPresignSignatureError(StorageError):
    status_code = 403
    code = "invalid_presign_signature"

    def __init__(self):
        super().__init__("Invalid or expired storage signature")


class PayloadTooLargeError(StorageError):
    status_code = 413
    code = "payload_too_large"


class StorageConfigError(StorageError):
    status_code = 500
    code = "storage_config_error"


class StoredObjectMeta(BaseModel):
    key: str
    size_bytes: int
    content_type: str
    sha256: str
    etag: str
    updated_at: datetime


class PresignedUrl(BaseModel):
    method: Method
    url: str
    expires_at: datetime
    headers: dict[str, str] = Field(default_factory=dict)


def normalize_object_key(key: str) -> str:
    if len(key) > 512 or any(
        not re.fullmatch(r"[\w-][\w. -]*", part)
        or part.endswith((" ", "."))
        or PureWindowsPath(part).is_reserved()
        or len(part.encode()) > 255
        for part in key.split("/")
    ):
        raise InvalidObjectKeyError("Invalid object key")
    return key


def _now() -> datetime:
    return datetime.now(UTC).replace(microsecond=0)


def _ttl(value: int) -> int:
    if type(value) is not int or not 1 <= value <= 3600:
        raise StorageConfigError("Presign lifetime must be between 1 and 3600 seconds")
    return value


def _content_type(value: str) -> str:
    if not value or not value.isascii() or not value.isprintable():
        raise StorageConfigError("Invalid content type")
    return value


def attachment(filename: str) -> str:
    name = filename.replace("\\", "/").split("/")[-1]
    name = "".join(c for c in name if c.isprintable()) or "download"
    fallback = re.sub(r"[^a-zA-Z0-9._ -]", "_", name)
    return (
        f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"
    )


class ObjectStorage(ABC):
    def __init__(self, default_expiry: int):
        self.default_expiry = _ttl(default_expiry)

    @abstractmethod
    async def put_bytes(
        self, key: str, data: bytes, *, content_type: str = BINARY
    ) -> StoredObjectMeta: ...

    @abstractmethod
    async def get_bytes(self, key: str) -> bytes: ...

    @abstractmethod
    async def head(self, key: str) -> StoredObjectMeta | None: ...

    async def exists(self, key: str) -> bool:
        return await self.head(key) is not None

    @abstractmethod
    async def delete(self, key: str) -> bool: ...

    def presign_get(
        self,
        key: str,
        *,
        expires_in: int | None = None,
        download_filename: str | None = None,
        content_type: str | None = None,
    ) -> PresignedUrl:
        return self._presign(
            "GET",
            normalize_object_key(key),
            _ttl(self.default_expiry if expires_in is None else expires_in),
            _content_type(content_type) if content_type is not None else None,
            None,
            download_filename,
        )

    def presign_put(
        self,
        key: str,
        *,
        expires_in: int | None = None,
        content_type: str = BINARY,
        max_size_bytes: int | None = None,
    ) -> PresignedUrl:
        if max_size_bytes is not None and (
            type(max_size_bytes) is not int or max_size_bytes < 0
        ):
            raise StorageConfigError("Invalid maximum upload size")
        return self._presign(
            "PUT",
            normalize_object_key(key),
            _ttl(self.default_expiry if expires_in is None else expires_in),
            _content_type(content_type),
            max_size_bytes,
            None,
        )

    @abstractmethod
    def _presign(
        self,
        method: Method,
        key: str,
        ttl: int,
        ct: str | None,
        limit: int | None,
        filename: str | None,
    ) -> PresignedUrl: ...


@contextmanager
def _staged(path: Path, data: bytes) -> Generator[Path, None, None]:
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".stage-", delete=False
    ) as tmp:
        staged = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.close()  # Windows requires a closed handle for replace.
            yield staged
        finally:
            tmp.close()
            staged.unlink(missing_ok=True)


class LocalObjectStorage(ObjectStorage):
    def __init__(
        self,
        root_dir: Path,
        secret: str,
        default_expiry: int = 900,
        *,
        public_base_url: str = "",
    ):
        super().__init__(default_expiry)
        if not secret.strip():
            raise StorageConfigError("Local signing secret is required")
        self.root = root_dir.absolute()
        self.base_url = public_base_url.rstrip("/")
        self.signing_key = hmac.digest(
            secret.encode(), b"aegistondoc:local-storage-presign:v1", "sha256"
        )

    def _checked(self, path: Path) -> Path:
        root = self.root.resolve()
        resolved = path.resolve()
        if not resolved.is_relative_to(root) or resolved != root / path.relative_to(
            self.root
        ):
            raise InvalidObjectKeyError("Object path contains a filesystem link")
        return path

    @contextmanager
    def _paths(
        self, key: str, *, create: bool = False
    ) -> Generator[tuple[Path, Path], None, None]:
        target = self._checked(self.root / normalize_object_key(key))
        digest = hashlib.sha256(key.encode()).hexdigest()
        meta = self._checked(self.root / ".meta" / (digest + ".json"))
        # A persistent bucket lock coordinates both replacements across worker processes.
        lock = self._checked(meta.parent / ".lock")
        if create:
            meta.parent.mkdir(parents=True, exist_ok=True)
        with lock.open("a+b" if create else "r+b") as handle:
            if os.name == "nt":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX)
            yield target, meta  # Closing the file releases the operating system lock.

    def _put(self, key: str, data: bytes, ct: str) -> StoredObjectMeta:
        digest = hashlib.sha256(data).hexdigest()
        result = StoredObjectMeta(
            key=key,
            size_bytes=len(data),
            sha256=digest,
            etag=digest,
            content_type=_content_type(ct),
            updated_at=datetime.now(UTC),
        )
        with self._paths(key, create=True) as (target, meta):
            if target.exists() and not meta.is_file():
                raise InvalidObjectKeyError(
                    "Object key conflicts with an existing path"
                )
            target.parent.mkdir(parents=True, exist_ok=True)
            with (
                _staged(target, data) as payload,
                _staged(meta, result.model_dump_json().encode()) as metadata,
            ):
                previous = meta.read_bytes() if meta.exists() else None
                os.replace(metadata, meta)
                try:
                    os.replace(payload, target)
                except OSError:
                    if previous is None:
                        meta.unlink()
                    else:
                        with _staged(meta, previous) as backup:
                            os.replace(backup, meta)
                    raise
        return result

    async def put_bytes(
        self, key: str, data: bytes, *, content_type: str = BINARY
    ) -> StoredObjectMeta:
        return await asyncio.to_thread(self._put, key, data, content_type)

    def _read(self, key: str, *, body: bool) -> tuple[StoredObjectMeta, bytes]:
        try:
            with self._paths(key) as (target, meta):
                if not target.is_file():
                    raise FileNotFoundError
                return StoredObjectMeta.model_validate_json(
                    meta.read_bytes()
                ), target.read_bytes() if body else b""
        except FileNotFoundError:
            raise ObjectNotFoundError("Object does not exist") from None

    async def read_object(self, key: str) -> tuple[StoredObjectMeta, bytes]:
        return await asyncio.to_thread(self._read, key, body=True)

    async def get_bytes(self, key: str) -> bytes:
        return (await self.read_object(key))[1]

    async def head(self, key: str) -> StoredObjectMeta | None:
        try:
            return (await asyncio.to_thread(self._read, key, body=False))[0]
        except ObjectNotFoundError:
            return None

    def _delete(self, key: str) -> bool:
        try:
            with self._paths(key) as (target, meta):
                if not meta.exists():
                    return False
                existed = target.is_file()
                target.unlink(missing_ok=True)
                meta.unlink()
                return existed
        except FileNotFoundError:
            return False

    async def delete(self, key: str) -> bool:
        return await asyncio.to_thread(self._delete, key)

    def _signature(self, method: str, key: str, fields: Mapping[str, str]) -> str:
        canonical = json.dumps(
            [method, key, dict(fields)], sort_keys=True, separators=(",", ":")
        )
        return hmac.new(
            self.signing_key, canonical.encode(), hashlib.sha256
        ).hexdigest()

    def _presign(
        self,
        method: Method,
        key: str,
        ttl: int,
        ct: str | None,
        limit: int | None,
        filename: str | None,
    ) -> PresignedUrl:
        expiry = _now() + timedelta(seconds=ttl)
        fields = {"exp": str(int(expiry.timestamp()))}
        if ct is not None:
            fields["ct"] = ct
        if limit is not None:
            fields["max_bytes"] = str(limit)
        if filename is not None:
            fields["filename"] = filename
        fields["sig"] = self._signature(method, key, fields)
        return PresignedUrl(
            method=method,
            url=f"{self.base_url}/api/v1/storage/signed/{quote(key)}?{urlencode(fields)}",
            expires_at=expiry,
            headers={"Content-Type": ct} if method == "PUT" and ct else {},
        )

    def verify_presigned_request(
        self,
        method: str,
        key: str,
        query: Mapping[str, str],
        *,
        request_content_type: str = "",
        now: datetime | None = None,
    ) -> None:
        fields = dict(query)
        signature = fields.pop("sig", "")
        try:
            normalize_object_key(key)
            expected = self._signature(method, key, fields)
            if (
                not hmac.compare_digest(expected.encode(), signature.encode())
                or int(fields["exp"]) <= (now or _now()).timestamp()
            ):
                raise InvalidPresignSignatureError()
            if (
                method == "PUT"
                and fields["ct"].partition(";")[0].strip().lower()
                != request_content_type.partition(";")[0].strip().lower()
            ):
                raise InvalidPresignSignatureError()
        except (ValueError, KeyError, InvalidObjectKeyError):
            raise InvalidPresignSignatureError() from None


class OssObjectStorage(ObjectStorage):
    def __init__(
        self, settings: ServiceSettings, *, http_client: httpx.AsyncClient | None = None
    ):
        super().__init__(settings.storage_presign_expire_seconds)
        for field in (
            "oss_bucket",
            "oss_access_key_id",
            "oss_access_key_secret",
            "oss_endpoint",
            "oss_region",
        ):
            if not getattr(settings, field).strip():
                raise StorageConfigError(f"{field} is required")
        self.bucket = settings.oss_bucket
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*[a-z0-9]", self.bucket):
            raise StorageConfigError("Invalid OSS bucket name")
        endpoint = settings.oss_endpoint.rstrip("/")
        parsed = urlsplit(endpoint if "://" in endpoint else "https://" + endpoint)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username is not None
            or parsed.path
            or parsed.query
            or parsed.fragment
        ):
            raise StorageConfigError("Invalid OSS endpoint")
        self.host = parsed.netloc
        if not self.host.startswith(self.bucket + "."):
            self.host = self.bucket + "." + self.host
        self.origin = f"{parsed.scheme}://{self.host}"
        self.region = settings.oss_region
        self.access_id = settings.oss_access_key_id
        self.secret = settings.oss_access_key_secret
        self.client = http_client

    def _scope(self, stamp: str) -> str:
        return f"{stamp[:8]}/{self.region}/oss/aliyun_v4_request"

    def _sign(
        self, method: str, key: str, stamp: str, query: str, headers: Mapping[str, str]
    ) -> str:
        canonical_headers = {k.lower(): v.strip() for k, v in headers.items()}
        header_lines = "".join(
            f"{k}:{canonical_headers[k]}\n" for k in sorted(canonical_headers)
        )
        canonical = "\n".join(
            (
                method,
                quote(f"/{self.bucket}/{key}"),
                query,
                header_lines,
                "host",
                "UNSIGNED-PAYLOAD",
            )
        )
        scope = self._scope(stamp)
        to_sign = "\n".join(
            (V4, stamp, scope, hashlib.sha256(canonical.encode()).hexdigest())
        )
        signing_key = ("aliyun_v4" + self.secret).encode()
        for part in scope.split("/"):
            signing_key = hmac.digest(signing_key, part.encode(), "sha256")
        return hmac.new(signing_key, to_sign.encode(), hashlib.sha256).hexdigest()

    async def _request(
        self,
        method: str,
        key: str,
        *,
        data: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        url = self.origin + "/" + quote(normalize_object_key(key))
        stamp = _now().strftime("%Y%m%dT%H%M%SZ")
        signed = {
            "host": self.host,
            "x-oss-date": stamp,
            "x-oss-content-sha256": "UNSIGNED-PAYLOAD",
            **(headers or {}),
        }
        signature = self._sign(method, key, stamp, "", signed)
        signed["Authorization"] = (
            f"{V4} Credential={self.access_id}/{self._scope(stamp)},AdditionalHeaders=host,Signature={signature}"
        )
        if self.client is None:
            async with httpx.AsyncClient() as client:
                response = await client.request(
                    method, url, headers=signed, content=data
                )
        else:
            response = await self.client.request(
                method, url, headers=signed, content=data
            )
        if response.status_code != 404:
            response.raise_for_status()
        return response

    async def put_bytes(
        self, key: str, data: bytes, *, content_type: str = BINARY
    ) -> StoredObjectMeta:
        digest = hashlib.sha256(data).hexdigest()
        response = await self._request(
            "PUT",
            key,
            data=data,
            headers={
                "Content-Type": _content_type(content_type),
                "x-oss-meta-sha256": digest,
            },
        )
        response.raise_for_status()
        return StoredObjectMeta(
            key=key,
            size_bytes=len(data),
            content_type=content_type,
            sha256=digest,
            etag=response.headers["etag"].strip('"'),
            updated_at=parsedate_to_datetime(response.headers["date"])
            if "date" in response.headers
            else _now(),
        )

    async def get_bytes(self, key: str) -> bytes:
        response = await self._request("GET", key)
        if response.status_code == 404:
            raise ObjectNotFoundError("Object does not exist")
        return response.content

    async def head(self, key: str) -> StoredObjectMeta | None:
        response = await self._request("HEAD", key)
        if response.status_code == 404:
            return None
        digest = response.headers.get("x-oss-meta-sha256")
        if not digest:
            # Direct presigned uploads have no application-supplied checksum.
            # Use the GET response's metadata and body from the same version.
            response = await self._request("GET", key)
            if response.status_code == 404:
                return None
            digest = hashlib.sha256(response.content).hexdigest()
        headers = response.headers
        return StoredObjectMeta(
            key=key,
            size_bytes=int(headers["content-length"]),
            content_type=headers.get("content-type", BINARY),
            sha256=digest,
            etag=headers["etag"].strip('"'),
            updated_at=parsedate_to_datetime(headers["last-modified"]),
        )

    async def exists(self, key: str) -> bool:
        return (await self._request("HEAD", key)).status_code != 404

    async def delete(self, key: str) -> bool:
        # OSS DeleteObject also returns 204 for an already absent key.
        if not await self.exists(key):
            return False
        return (await self._request("DELETE", key)).status_code != 404

    def _presign(
        self,
        method: Method,
        key: str,
        ttl: int,
        ct: str | None,
        limit: int | None,
        filename: str | None,
    ) -> PresignedUrl:
        if limit is not None:
            raise StorageConfigError(
                "OSS PUT URLs do not support a maximum upload size"
            )
        now = _now()
        stamp = now.strftime("%Y%m%dT%H%M%SZ")
        fields = {
            "x-oss-signature-version": V4,
            "x-oss-credential": f"{self.access_id}/{self._scope(stamp)}",
            "x-oss-date": stamp,
            "x-oss-expires": str(ttl),
            "x-oss-additional-headers": "host",
        }
        if method == "GET" and ct:
            fields["response-content-type"] = ct
        if filename is not None:
            fields["response-content-disposition"] = attachment(filename)
        query = urlencode(sorted(fields.items()), quote_via=quote)
        headers = {"Content-Type": ct} if method == "PUT" and ct else {}
        signature = self._sign(
            method, key, stamp, query, {"host": self.host, **headers}
        )
        return PresignedUrl(
            method=method,
            url=f"{self.origin}/{quote(key)}?{query}&x-oss-signature={signature}",
            expires_at=now + timedelta(seconds=ttl),
            headers=headers,
        )


def create_object_storage(
    settings: ServiceSettings, *, http_client: httpx.AsyncClient | None = None
) -> ObjectStorage:
    if settings.storage_backend == "oss":
        return OssObjectStorage(settings, http_client=http_client)
    return LocalObjectStorage(
        settings.local_storage_dir,
        settings.jwt_secret_key,
        settings.storage_presign_expire_seconds,
    )
