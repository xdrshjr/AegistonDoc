from collections.abc import Awaitable, Callable
from math import isfinite
from time import monotonic

import httpx
import structlog
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from openai import APIConnectionError, APIStatusError, APITimeoutError, OpenAIError
from sqlalchemy import select

from .ai_hub import ModelHub
from .auth.dependencies import Session, require_sys_roles
from .db.models import AiModelSlot, AuditLog, User
from .model_slots import (
    KbSlotType,
    Probe,
    ProbeResult,
    SlotKey,
    SlotView,
    SlotWrite,
    StoredSlot,
)
from .model_transport import (
    ERROR_SUMMARY_EXTENSION,
    redact_error_message,
    upstream_error_summary,
)
from .observability.tracing import get_current_trace_id

logger = structlog.get_logger(__name__)


def admin_log(actor, key, action, **details):
    return AuditLog(
        actor_user_id=actor.id,
        actor_type="user",
        action=f"admin.model_slot.{action}",
        resource_type="ai_model_slot",
        resource_id=key,
        trace_id=get_current_trace_id(),
        details=details,
    )


def locked(row):
    return row.slot_type == "embedding" and row.extra_config.get("locked") is True


def _vector_space(hub: ModelHub, slot: AiModelSlot | SlotWrite[KbSlotType]):
    default_url = (
        hub.settings.dashscope_base_url
        if slot.provider == "dashscope"
        else hub.settings.openai_compatible_base_url
    )
    return (
        slot.slot_type,
        slot.provider,
        (slot.base_url or default_url or "").rstrip("/"),
        slot.model_name,
        slot.extra_config.get("dimensions"),
        slot.extra_config.get("send_dimensions", True),
    )


def _probe_error_detail(exc: Exception) -> str:
    if isinstance(exc, (APITimeoutError, httpx.TimeoutException, TimeoutError)):
        return "Request timed out"
    if isinstance(exc, APIConnectionError) and isinstance(
        exc.__cause__, (httpx.RequestError, TimeoutError)
    ):
        return _probe_error_detail(exc.__cause__)
    if isinstance(exc, (APIStatusError, httpx.HTTPStatusError)):
        status = f"HTTP {exc.response.status_code}"
        summary = exc.response.extensions.get(ERROR_SUMMARY_EXTENSION)
        if summary is None:
            summary = upstream_error_summary(exc.response.text, exc.request)
        return (
            f"{status} · {summary}"[:256] if summary and summary != status else status
        )
    if isinstance(exc, HTTPException):
        summary = redact_error_message(str(exc.detail))
        return f"HTTP {exc.status_code} · {summary}"[:256]
    if isinstance(exc, (APIConnectionError, httpx.RequestError)):
        try:
            request = exc.request
        except RuntimeError:
            request = None
        return redact_error_message(str(exc), request) or "Model connection failed"
    if isinstance(exc, (OpenAIError, httpx.HTTPError)):
        return redact_error_message(str(exc)) or "Model request failed"
    return "Model returned an invalid response"


def _embedding_probe_result(
    vectors: list[list[float]], target_dim: int | None, batch_size: int
) -> tuple[bool, str]:
    if len(vectors) != 2:
        return False, "Unexpected embedding count"
    for vector in vectors:
        if target_dim is not None and len(vector) != target_dim:
            return False, (
                f"Embedding dimension mismatch: expected {target_dim}, got {len(vector)}"
            )
        if not any(vector) or not all(
            isinstance(value, (float, int)) and isfinite(value) for value in vector
        ):
            return False, "Embedding vector must be finite and nonzero"
    return True, f"OK · {len(vectors[0])}d · batch<={batch_size}"


def model_slot_router(
    slot_type,
    collab: bool,
    *,
    expected_embedding_dim: int | None = None,
    embedding_guard: Callable[..., Awaitable[None]] | None = None,
):
    admin_role = "sys_admin" if collab else "kb_admin"
    admin = Depends(require_sys_roles(admin_role))
    reader = Depends(require_sys_roles(admin_role, "auditor")) if collab else admin
    write_type = SlotWrite[slot_type]
    router = APIRouter(prefix="/api/v1/admin/model-slots", tags=["model-slots"])

    @router.get(
        "", operation_id="listModelSlots", response_model=list[SlotView[slot_type]]
    )
    async def list_slots(session: Session, actor: User = reader):
        rows = await session.scalars(select(AiModelSlot).order_by(AiModelSlot.slot_key))
        return [StoredSlot.model_validate(row).public() for row in rows]

    @router.put(
        "/{slot_key}", operation_id="putModelSlot", response_model=SlotView[slot_type]
    )
    async def put(
        slot_key: SlotKey,
        data: write_type,  # pyright: ignore[reportInvalidTypeForm] -- FastAPI reads the per-service schema.
        request: Request,
        session: Session,
        actor: User = admin,
    ):
        if expected_embedding_dim is not None and data.slot_type == "embedding":
            dimensions = data.extra_config.setdefault(
                "dimensions", expected_embedding_dim
            )
            if dimensions != expected_embedding_dim:
                raise HTTPException(
                    422, f"Embedding dimensions must be {expected_embedding_dim}"
                )
        hub: ModelHub = request.app.state.model_hub
        await hub.lock_slot(session, slot_key)
        row = await session.scalar(
            select(AiModelSlot).where(AiModelSlot.slot_key == slot_key)
        )
        changes_space = (
            data.slot_type == "embedding"
            or (row is not None and row.slot_type == "embedding")
        ) and (row is None or _vector_space(hub, row) != _vector_space(hub, data))
        if row is not None and locked(row):
            if changes_space:
                raise HTTPException(
                    409,
                    "Unlock the embedding slot before changing its vector space",
                )
            if data.extra_config.get("locked") is not False:
                data.extra_config["locked"] = True
        if changes_space and embedding_guard is not None:
            await embedding_guard(
                session=session,
                hub=hub,
                slot_key=slot_key,
                existing=row,
                incoming=data,
                action="put",
            )
        if row is None:
            row = AiModelSlot(slot_key=slot_key)
            session.add(row)
        for key, value in data.model_dump(exclude={"api_key"}).items():
            setattr(row, key, value)
        if data.api_key is not None:
            row.api_key_encrypted = hub.encrypt(data.api_key)
        row.updated_by_id = actor.id
        session.add(admin_log(actor, slot_key, "put"))
        view = StoredSlot.model_validate(row).public()
        await hub.redis.delete(hub.cache_key(slot_key))
        return view

    @router.delete("/{slot_key}", operation_id="deleteModelSlot", status_code=204)
    async def delete(
        slot_key: SlotKey, request: Request, session: Session, actor: User = admin
    ):
        hub: ModelHub = request.app.state.model_hub
        await hub.lock_slot(session, slot_key)
        row = await session.scalar(
            select(AiModelSlot).where(AiModelSlot.slot_key == slot_key)
        )
        if row is None:
            raise HTTPException(404, "Model slot is not configured")
        if locked(row):
            raise HTTPException(409, "Unlock the embedding slot before deleting it")
        if row.slot_type == "embedding" and embedding_guard is not None:
            await embedding_guard(
                session=session,
                hub=hub,
                slot_key=slot_key,
                existing=row,
                incoming=None,
                action="delete",
            )
        await session.delete(row)
        session.add(admin_log(actor, slot_key, "delete"))
        await hub.redis.delete(hub.cache_key(slot_key))
        return Response(status_code=204)

    @router.post(
        "/test", operation_id="testModelSlot", response_model=ProbeResult[slot_type]
    )
    async def probe(
        data: Probe, request: Request, session: Session, actor: User = admin
    ):
        hub: ModelHub = request.app.state.model_hub
        # Release the authentication connection while the provider and its audit run.
        await session.commit()
        key = data.slot_key
        slot = await hub.slot(key)
        start = monotonic()
        ok, detail = True, "OK"
        try:
            if slot.slot_type == "embedding":
                embeddings, slot = await hub.resolve_embeddings(
                    key, actor_user_id=actor.id
                )
                vectors = await embeddings.aembed_documents(["ping", "pong"])
                target_dim = expected_embedding_dim or slot.extra_config.get(
                    "dimensions"
                )
                ok, detail = _embedding_probe_result(
                    vectors, target_dim, hub.embedding_batch_size(slot)
                )
            elif slot.slot_type == "rerank":
                items = await hub.rerank(
                    "ping", ["ping"], top_n=1, slot_key=key, actor_user_id=actor.id
                )
                if not items:
                    ok, detail = False, "No rerank result"
            else:
                chat = await hub.get_chat_model(key, actor_user_id=actor.id)
                await chat.ainvoke("ping")
        except (
            OpenAIError,
            httpx.HTTPError,
            HTTPException,
            TimeoutError,
            ValueError,
            LookupError,
        ) as exc:
            ok, detail = False, _probe_error_detail(exc)
        if not ok:
            logger.warning(
                "model_slot_probe_failed",
                slot_key=key,
                slot_type=slot.slot_type,
                detail=detail,
            )
        elapsed = int((monotonic() - start) * 1000)
        async with hub.sessions.begin() as audit_session:
            audit_session.add(admin_log(actor, key, "test", ok=ok, latency_ms=elapsed))
        return {
            "ok": ok,
            "detail": detail,
            "slot_type": slot.slot_type,
            "model_name": slot.model_name,
            "latency_ms": elapsed,
        }

    return router
