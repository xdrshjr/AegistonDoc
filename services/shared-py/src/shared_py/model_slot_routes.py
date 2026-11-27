from time import monotonic

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from openai import OpenAIError
from sqlalchemy import select

from .ai_hub import ModelHub
from .auth.dependencies import Session, require_sys_roles
from .db.models import AiModelSlot, AuditLog, User
from .model_slots import (
    Probe,
    ProbeResult,
    SlotKey,
    SlotView,
    SlotWrite,
    StoredSlot,
)
from .observability.tracing import get_current_trace_id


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


def model_slot_router(slot_type, collab: bool):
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
        hub: ModelHub = request.app.state.model_hub
        await hub.lock_slot(session, slot_key)
        row = await session.scalar(
            select(AiModelSlot).where(AiModelSlot.slot_key == slot_key)
        )
        if row is None:
            row = AiModelSlot(slot_key=slot_key)
            session.add(row)
        elif locked(row) and data.extra_config.get("locked") is not False:
            if (
                row.slot_type != data.slot_type
                or row.model_name != data.model_name
                or row.extra_config.get("dimensions")
                != data.extra_config.get("dimensions")
            ):
                raise HTTPException(
                    409,
                    "Unlock the embedding slot before changing its vector space",
                )
            data.extra_config["locked"] = True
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
                embeddings = await hub.get_embeddings(key, actor_user_id=actor.id)
                vector = await embeddings.aembed_query("ping")
                if not vector or len(vector) != slot.extra_config.get(
                    "dimensions", len(vector)
                ):
                    ok, detail = False, "Unexpected embedding dimension"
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
        ):
            # Provider errors can include credentials and prompt content.
            ok, detail = False, "Model request failed"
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
