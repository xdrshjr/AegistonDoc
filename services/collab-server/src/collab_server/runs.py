"""LangGraph FetchStreamTransport endpoints for collaboration threads."""

from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import (
    AliasChoices,
    BaseModel,
    Field,
    StringConstraints,
    TypeAdapter,
    ValidationError,
    model_validator,
)
from shared_py.auth.dependencies import Session
from shared_py.auth.security import AuthError
from shared_py.observability.tracing import inject_trace_headers
from shared_py.schemas.stream import (
    AgentMode,
    CollabAgentState,
    CommitMode,
    StreamMessage,
)

from .agents.runtime import AgentRuntime, RunCommand
from .agents.tools import ToolContext, ToolServices
from .documents import _document
from .streaming import require_thread
from .workspaces import Member

router = APIRouter(prefix="/api/v1/threads", tags=["threads"])
Mode = TypeAdapter(AgentMode)
UserText = Annotated[
    str, StringConstraints(min_length=1, max_length=50_000, pattern=r"\S")
]


def _thread_mode(value: str) -> AgentMode:
    try:
        return Mode.validate_python(value)
    except ValidationError:
        return "chat"


class RunMessage(BaseModel):
    id: str | None = Field(default=None, max_length=255)
    type: Literal["user", "human"] = Field(
        validation_alias=AliasChoices("type", "role")
    )
    content: (
        UserText
        | Annotated[list[str | dict[str, Any]], Field(min_length=1, max_length=32)]
    )


class RunOptions(BaseModel, extra="forbid"):
    agent_mode: AgentMode | None = None
    document_id: UUID | None = None
    commit_mode: CommitMode = "live_preview"
    lease_token: UUID | None = None
    thinking: bool | None = None


class RunInput(RunOptions):
    messages: list[RunMessage] = Field(default_factory=list, max_length=30)
    prompt: UserText | None = None


class RunContext(RunOptions):
    thread_id: UUID | None = None


class TransportConfig(BaseModel):
    configurable: RunContext | None = None


class StreamThreadRun(RunInput):
    input: RunInput | None = None
    context: RunContext | None = None
    config: TransportConfig | None = None
    stream_subgraphs: bool | None = Field(default=None, alias="streamSubgraphs")
    command: RunCommand | None = None

    def contexts(self) -> tuple[RunContext, ...]:
        sdk_context = self.config.configurable if self.config else None
        return tuple(
            context for context in (sdk_context, self.context) if context is not None
        )

    def submission(self) -> RunInput:
        options: dict[str, Any] = {}
        for context in self.contexts():
            options.update(
                context.model_dump(exclude_unset=True, exclude={"thread_id"})
            )
        if self.input:
            options.update(self.input.model_dump(exclude_unset=True))
        options.update(
            self.model_dump(
                exclude_unset=True,
                exclude={"context", "input", "command", "config", "stream_subgraphs"},
            )
        )
        return RunInput.model_validate(options)

    @model_validator(mode="after")
    def check_input(self):
        submission = self.submission()
        has_input = bool(submission.messages or submission.prompt)
        if self.command is None and not has_input:
            raise ValueError("Provide messages or a prompt")
        if self.command is not None and has_input:
            raise ValueError("Resume an interrupt without new messages")
        return self


@router.get("/{thread_id}/state", operation_id="getThreadState")
async def get_thread_state(
    thread_id: UUID,
    request: Request,
    actor: Member,
    session: Session,
) -> CollabAgentState:
    thread = await require_thread(session, actor, thread_id)
    runtime: AgentRuntime = request.app.state.agent_runtime
    state, found = await runtime.state(actor, thread_id, shared_fallback=True)
    if not found:
        state.agent_mode = _thread_mode(thread.agent_mode)
        state.active_doc_id = str(thread.document_id) if thread.document_id else None
    return state


@router.post(
    "/{thread_id}/runs/stream",
    operation_id="streamThreadRun",
    response_class=StreamingResponse,
    responses={
        200: {
            "description": "LangGraph run events and Redis resume cursors",
            "content": {"text/event-stream": {"schema": {"type": "string"}}},
        },
        409: {
            "description": "An active run, archived thread, or incompatible interrupt"
        },
    },
)
async def stream_thread_run(
    thread_id: UUID,
    data: StreamThreadRun,
    request: Request,
    actor: Member,
    session: Session,
) -> StreamingResponse:
    thread = await require_thread(session, actor, thread_id)
    if any(context.thread_id not in {None, thread_id} for context in data.contexts()):
        raise AuthError(
            409, "THREAD_ID_MISMATCH", "Run configuration does not match the thread URL"
        )
    if thread.status == "archived":
        raise AuthError(409, "THREAD_ARCHIVED", "Chat thread is archived")
    runtime: AgentRuntime = request.app.state.agent_runtime
    run_id = uuid4()
    submission = data.submission()
    services = ToolServices(
        request,
        request.app.state.memory,
        request.app.state.sidecar_client,
        request.app.state.kb_client,
        request.app.state.sandbox,
    )
    traceparent = inject_trace_headers().get("traceparent") or request.headers.get(
        "traceparent"
    )
    request_id = request.headers.get("X-Request-ID", "").strip()[:128]
    if not request_id.isascii() or not request_id.isprintable():
        request_id = str(run_id)
    viewer = actor.ws_role == "ws_viewer"
    lock_key = await runtime.lock(actor, thread_id, run_id)
    try:
        previous, _ = await runtime.state(actor, thread_id, shared_fallback=False)
        if bool(previous.interrupt) != bool(data.command):
            raise AuthError(
                409,
                "THREAD_INTERRUPT_MISMATCH",
                "Resume the pending interrupt or submit a new run on an idle thread",
            )
        if data.command:
            doc_id = UUID(previous.active_doc_id) if previous.active_doc_id else None
            if (
                submission.document_id is not None and submission.document_id != doc_id
            ) or (
                submission.agent_mode is not None
                and submission.agent_mode != previous.agent_mode
            ):
                raise AuthError(
                    409,
                    "THREAD_INTERRUPT_MISMATCH",
                    "Resume the original agent mode and document",
                )
            mode = previous.agent_mode
        else:
            doc_id = submission.document_id or thread.document_id
            mode = submission.agent_mode or _thread_mode(thread.agent_mode)
        doc = await _document(session, actor, doc_id) if doc_id is not None else None
        decision = data.command.resolve(previous) if data.command else None
        next_mode = decision.next_mode if decision and decision.approved else None
        if (
            mode in {"drafting", "review"} or next_mode in {"drafting", "review"}
        ) and doc is None:
            raise AuthError(422, "DOCUMENT_REQUIRED", "This mode needs a DOCX document")
        ctx = ToolContext(
            actor,
            doc_id,
            doc.version if doc else None,
            request_id,
            traceparent,
            None if viewer else submission.lease_token,
            "live_preview" if viewer else submission.commit_mode,
            services,
        )
        state = (
            previous
            if data.command
            else _initial_state(previous, submission, mode, doc_id)
        )
        replay = await runtime.start(
            ctx, thread_id, run_id, lock_key, state, decision, submission.thinking
        )
    except BaseException:
        await runtime.unlock(lock_key, run_id)
        raise
    return StreamingResponse(
        runtime.broker.subscribe(actor, thread_id, replay),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _initial_state(
    state: CollabAgentState,
    data: RunInput,
    mode: AgentMode,
    document_id: UUID | None,
) -> CollabAgentState:
    doc_id = str(document_id) if document_id else None
    previous_ids = {message.id for message in state.messages}
    for message in data.messages:
        if message.id is not None and message.id in previous_ids:
            continue
        state.messages.append(
            StreamMessage(
                id=message.id or str(uuid4()),
                type="human",
                content=message.content,
            )
        )
        previous_ids.add(message.id)
    if data.prompt:
        state.messages.append(
            StreamMessage(id=str(uuid4()), type="human", content=data.prompt)
        )
    if doc_id != state.active_doc_id or mode in {"drafting", "review"}:
        state.pending_doc_ops = []
        state.review_findings = []
    if mode in {"research", "review"}:
        state.citations = []
        state.kb_degraded_reason = None
    if mode == "research":
        state.research_notes = None
    state.agent_mode = mode
    state.active_doc_id = doc_id
    return state
