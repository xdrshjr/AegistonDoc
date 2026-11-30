from fastapi import APIRouter, HTTPException, Request, Response

from .storage import (
    InvalidPresignSignatureError,
    LocalObjectStorage,
    PayloadTooLargeError,
    StorageError,
    StoredObjectMeta,
    attachment,
)


def _verified_storage(request: Request, key: str) -> LocalObjectStorage:
    storage = getattr(request.app.state, "storage", None)
    if not isinstance(storage, LocalObjectStorage):
        raise HTTPException(404)
    query = request.query_params
    if len(query.multi_items()) != len(query):
        raise InvalidPresignSignatureError()
    storage.verify_presigned_request(
        request.method,
        key,
        query,
        request_content_type=request.headers.get("content-type", ""),
    )
    return storage


def local_storage_router() -> APIRouter:
    router = APIRouter(prefix="/api/v1/storage/signed", include_in_schema=False)

    @router.get("/{object_key:path}")
    async def download(request: Request, object_key: str) -> Response:
        try:
            storage = _verified_storage(request, object_key)
            meta, body = await storage.read_object(object_key)
        except StorageError as exc:
            raise HTTPException(exc.status_code, exc.message) from exc
        headers = {
            "ETag": f'"{meta.etag}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        }
        if filename := request.query_params.get("filename"):
            headers["Content-Disposition"] = attachment(filename)
        return Response(
            body,
            media_type=request.query_params.get("ct", meta.content_type),
            headers=headers,
        )

    @router.put("/{object_key:path}")
    async def upload(request: Request, object_key: str) -> StoredObjectMeta:
        try:
            storage = _verified_storage(request, object_key)
            value = request.query_params.get("max_bytes")
            limit = int(value) if value is not None else None
            body = bytearray()
            async for chunk in request.stream():
                if limit is not None and len(body) + len(chunk) > limit:
                    raise PayloadTooLargeError("Upload exceeds the signed size limit")
                body.extend(chunk)
            return await storage.put_bytes(
                object_key, bytes(body), content_type=request.query_params["ct"]
            )
        except StorageError as exc:
            raise HTTPException(exc.status_code, exc.message) from exc

    return router
