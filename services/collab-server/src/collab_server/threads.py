"""Workspace chat threads and Redis-backed SSE subscriptions."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import Field
from shared_py.auth.accounts import audit
from shared_py.auth.dependencies import Session
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError
from shared_py.schemas.stream import AgentMode
from sqlalchemy import select

from .memory import clear_thread_checkpoints
from .models import ChatThread, Document
from .streaming import StreamEventBroker, require_thread
from .workspaces import Member, Writer, workspace_id

router = APIRouter(prefix="/api/v1/threads", tags=["threads"])
ThreadTitle = Annotated[str, Field(min_length=1, max_length=255)]
ThreadModeFilter = Annotated[str, Field(min_length=1, max_length=32)]
ThreadStatus = Literal["active", "archived"]


class CreateThread(Schema):
    title: ThreadTitle
    document_id: UUID | None = None
    agent_mode: AgentMode = "chat"


class UpdateThread(Schema):
    title: ThreadTitle | None = None
    status: ThreadStatus | None = None


class ThreadInfo(Schema):
    id: UUID
    workspace_id: UUID
    document_id: UUID | None
    title: str
    agent_mode: str
    status: str
    last_stream_id: str | None
    created_by_id: UUID
    created_at: datetime
    updated_at: datetime


@router.get("", operation_id="listThreads", response_model=list[ThreadInfo])
async def list_threads(
    actor: Member,
    session: Session,
    document_id: UUID | None = None,
    agent_mode: ThreadModeFilter | None = None,
    status: ThreadStatus | None = None,
):
    query = select(ChatThread).where(ChatThread.workspace_id == workspace_id(actor))
    if document_id is not None:
        query = query.where(ChatThread.document_id == document_id)
    if agent_mode is not None:
        query = query.where(ChatThread.agent_mode == agent_mode)
    if status is not None:
        query = query.where(ChatThread.status == status)
    return (
        await session.scalars(
            query.order_by(ChatThread.updated_at.desc(), ChatThread.id)
        )
    ).all()


@router.post(
    "", operation_id="createThread", response_model=ThreadInfo, status_code=201
)
async def create_thread(
    data: CreateThread, request: Request, actor: Writer, session: Session
):
    workspace = workspace_id(actor)
    if data.document_id is not None and not await session.scalar(
        select(Document.id).where(
            Document.id == data.document_id, Document.workspace_id == workspace
        )
    ):
        raise AuthError(404, "DOCUMENT_NOT_FOUND", "Document not found")
    thread = ChatThread(
        workspace_id=workspace, created_by_id=actor.user_id, **data.model_dump()
    )
    session.add(thread)
    await session.flush()
    audit(
        session,
        request,
        actor.user_id,
        "thread.create",
        "chat_thread",
        thread.id,
        workspace,
    )
    return thread


@router.get("/{thread_id}", operation_id="getThread", response_model=ThreadInfo)
async def get_thread(thread_id: UUID, actor: Member, session: Session):
    return await require_thread(session, actor, thread_id)


@router.patch("/{thread_id}", operation_id="updateThread", response_model=ThreadInfo)
async def update_thread(
    thread_id: UUID,
    data: UpdateThread,
    request: Request,
    actor: Writer,
    session: Session,
):
    thread = await require_thread(session, actor, thread_id, lock=True)
    if data.title is not None:
        thread.title = data.title
    if data.status is not None:
        thread.status = data.status
    await session.flush()
    await session.refresh(thread)
    audit(
        session,
        request,
        actor.user_id,
        "thread.update",
        "chat_thread",
        thread.id,
        thread.workspace_id,
    )
    return thread


@router.delete("/{thread_id}", operation_id="deleteThread", status_code=204)
async def delete_thread(
    thread_id: UUID, request: Request, actor: Writer, session: Session
):
    thread = await require_thread(session, actor, thread_id, lock=True)
    await clear_thread_checkpoints(session, thread_id, thread.workspace_id)
    audit(
        session,
        request,
        actor.user_id,
        "thread.delete",
        "chat_thread",
        thread.id,
        thread.workspace_id,
    )
    await session.delete(thread)
    await session.flush()
    broker: StreamEventBroker = request.app.state.stream_broker
    await broker.delete(thread.workspace_id, thread_id)


@router.get(
    "/{thread_id}/stream",
    operation_id="streamThreadEvents",
    response_class=StreamingResponse,
    responses={
        200: {
            "description": "Redis-backed Server-Sent Events",
            "content": {"text/event-stream": {"schema": {"type": "string"}}},
        },
        410: {"description": "The resume cursor has expired"},
    },
)
async def stream_thread_events(
    thread_id: UUID,
    request: Request,
    actor: Member,
    last_event_id: Annotated[str | None, Query(max_length=41)] = None,
    last_event_header: Annotated[
        str | None, Header(alias="Last-Event-ID", max_length=41)
    ] = None,
) -> StreamingResponse:
    broker: StreamEventBroker = request.app.state.stream_broker
    cursor = last_event_header if last_event_header is not None else last_event_id
    replay = await broker.prepare(actor, thread_id, cursor)
    return StreamingResponse(
        broker.subscribe(actor, thread_id, replay),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
