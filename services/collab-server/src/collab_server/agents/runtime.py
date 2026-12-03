"""Run and resume the collaboration graph independently of the SSE connection."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any, Literal, NotRequired, TypedDict
from uuid import UUID, uuid4

import structlog
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import merge_configs
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, Interrupt, StateSnapshot, interrupt
from pydantic import BaseModel
from shared_py.ai_hub import GlobalChatModelError
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import AuthError
from shared_py.schemas.stream import (
    CollabAgentState,
    InterruptPayload,
    OutlineText,
    StreamInterrupt,
    StreamMessage,
)

from ..memory import Markdown, MemoryService, checkpoint_config
from ..streaming import WRITE_ROLES, Replay, StreamEventBroker, StreamEventType
from ..workspaces import workspace_id
from .checkpoints import ViewerSaver, WorkspaceSaver
from .modes import run_mode
from .tools import ToolContext, apply_document_ops, write_memory_file

log = structlog.get_logger(__name__)
ModelResolver = Callable[[PrincipalContext, bool | None], Awaitable[BaseChatModel]]
_RUN_TIMEOUT = 300
_RELEASE = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
return 0
"""


class OutlineDecision(BaseModel, extra="forbid"):
    approved: bool
    outline_markdown: OutlineText | None = None
    feedback: Markdown | None = None
    next_mode: Literal["research", "drafting", "review", "chat"] | None = None


class RunCommand(BaseModel, extra="forbid"):
    resume: OutlineDecision | dict[str, OutlineDecision]

    def resolve(self, previous: CollabAgentState) -> OutlineDecision:
        if isinstance(self.resume, OutlineDecision):
            return self.resume
        pending = previous.graph_interrupts or []
        if len(pending) != 1 or set(self.resume) != {pending[0].id}:
            raise AuthError(
                409, "THREAD_INTERRUPT_MISMATCH", "The interrupt ID is stale"
            )
        return self.resume[pending[0].id]


class GraphState(TypedDict):
    snapshot: dict[str, Any]
    commit_ops: NotRequired[list[dict[str, Any]]]


def _state(snapshot: StateSnapshot) -> CollabAgentState:
    state = CollabAgentState.model_validate(snapshot.values.get("snapshot", {}))
    _set_interrupts(state, snapshot.interrupts)
    return state


def _set_interrupts(state: CollabAgentState, interrupts: tuple[Interrupt, ...]) -> None:
    if interrupts:
        state.graph_interrupts = [
            StreamInterrupt(
                id=item.id, value=InterruptPayload.model_validate(item.value)
            )
            for item in interrupts
        ]
        state.interrupt = state.graph_interrupts[0].value


async def _confirm(state: GraphState, config: RunnableConfig) -> GraphState:
    snapshot = CollabAgentState.model_validate(state["snapshot"])
    payload = InterruptPayload(
        kind="outline_confirm",
        title="Confirm the outline",
        summary="Approve, revise, or reject the proposed outline.",
        outline_markdown=snapshot.outline_markdown,
        options=["approve", "reject"],
    )
    decision = OutlineDecision.model_validate(
        interrupt(payload.model_dump(mode="json"))
    )
    ctx = ToolContext.from_config(config)
    snapshot.interrupt = None
    snapshot.graph_interrupts = None
    snapshot.outline_confirmed = decision.approved
    if decision.feedback:
        snapshot.messages.append(
            StreamMessage(id=str(uuid4()), type="human", content=decision.feedback)
        )
    if decision.approved:
        outline = decision.outline_markdown or snapshot.outline_markdown
        assert outline is not None
        if ctx.principal.ws_role in WRITE_ROLES:
            await write_memory_file.ainvoke(
                {"path": "/outline.md", "content_markdown": outline}, config=config
            )
        snapshot.outline_markdown = outline
        if snapshot.todos:
            snapshot.todos[0].status = "in_progress"
        if decision.next_mode:
            snapshot.agent_mode = decision.next_mode
    else:
        for todo in snapshot.todos:
            todo.status = "cancelled"
    return {"snapshot": snapshot.model_dump(mode="json")}


def _after_confirmation(state: GraphState) -> Literal["execute", "__end__"]:
    return "execute" if state["snapshot"]["agent_mode"] != "planner" else "__end__"


def _after_execution(
    state: GraphState, config: RunnableConfig
) -> Literal["confirm", "apply", "__end__"]:
    snapshot = state["snapshot"]
    if snapshot["agent_mode"] == "planner":
        return "confirm"
    ctx = ToolContext.from_config(config)
    if (
        snapshot["agent_mode"] == "drafting"
        and state.get("commit_ops")
        and ctx.commit_mode == "sidecar_commit"
    ):
        return "apply"
    return "__end__"


class AgentRuntime:
    def __init__(
        self,
        memory: MemoryService,
        broker: StreamEventBroker,
        model_resolver: ModelResolver,
    ):
        self.memory = memory
        self.broker = broker
        self.model_resolver = model_resolver
        self.tasks: set[asyncio.Task[None]] = set()

    def _graph(self, actor: PrincipalContext, thread_id: UUID, viewer_run: bool):
        if viewer_run:
            saver = ViewerSaver(
                self.broker.cache,
                self.broker.run_key(actor, thread_id, True) + ":checkpoint",
                self.broker.ttl_seconds,
            )
        else:
            saver = WorkspaceSaver(self.memory, actor, thread_id)
        graph = StateGraph(GraphState)  # ty: ignore[invalid-argument-type]
        graph.add_node("execute", self._execute)
        graph.add_node("confirm", _confirm)
        graph.add_node("apply", self._apply)
        graph.add_edge(START, "execute")
        graph.add_conditional_edges("execute", _after_execution)
        graph.add_conditional_edges("confirm", _after_confirmation)
        graph.add_edge("apply", END)
        return graph.compile(checkpointer=saver)

    async def _execute(self, state: GraphState, config: RunnableConfig) -> GraphState:
        ctx = ToolContext.from_config(config)
        values = config["configurable"]
        model = await self.model_resolver(ctx.principal, values["thinking"])
        snapshot = CollabAgentState.model_validate(state["snapshot"])
        snapshot = await run_mode(model, snapshot, config, values["collab_run_id"])
        commit_ops = []
        if snapshot.agent_mode == "drafting" and ctx.commit_mode == "sidecar_commit":
            commit_ops = [op.model_dump(mode="json") for op in snapshot.pending_doc_ops]
            snapshot.pending_doc_ops = []
        return {"snapshot": snapshot.model_dump(mode="json"), "commit_ops": commit_ops}

    async def _apply(self, state: GraphState, config: RunnableConfig) -> GraphState:
        result = await apply_document_ops.ainvoke(
            {"ops": state["commit_ops"]}, config=config
        )
        get_stream_writer()({"kind": "doc_ops_committed", **result})
        return {"snapshot": state["snapshot"], "commit_ops": []}

    async def state(
        self, actor: PrincipalContext, thread_id: UUID, *, shared_fallback: bool
    ) -> tuple[CollabAgentState, bool]:
        viewer_run = actor.ws_role == "ws_viewer"
        config = checkpoint_config(workspace_id(actor), thread_id)
        result = await self._graph(actor, thread_id, viewer_run).aget_state(config)
        if viewer_run and shared_fallback and not result.values:
            result = await self._graph(actor, thread_id, False).aget_state(config)
        return _state(result), bool(result.values)

    async def lock(self, actor: PrincipalContext, thread_id: UUID, run_id: UUID) -> str:
        key = (
            self.broker.run_key(actor, thread_id, actor.ws_role == "ws_viewer") + ":run"
        )
        if not await self.broker.cache.set(
            key, str(run_id), nx=True, ex=_RUN_TIMEOUT + 30
        ):
            raise AuthError(
                409, "THREAD_RUN_ACTIVE", "This thread already has an active run"
            )
        return key

    async def unlock(self, key: str, run_id: UUID) -> None:
        await self.broker.cache.eval(_RELEASE, 1, key, str(run_id))

    async def start(
        self,
        ctx: ToolContext,
        thread_id: UUID,
        run_id: UUID,
        lock_key: str,
        initial: CollabAgentState,
        decision: OutlineDecision | None,
        thinking: bool | None,
    ) -> Replay:
        viewer_run = ctx.principal.ws_role == "ws_viewer"

        async def publish(event: StreamEventType, data: object):
            return await self.broker.publish(
                ctx.principal,
                thread_id,
                event,
                data,
                viewer_run=viewer_run,
                run_id=run_id,
            )

        start = await publish(
            "metadata",
            {
                "run_id": str(run_id),
                "thread_id": str(thread_id),
                "attempt": 1,
                "agent_mode": initial.agent_mode,
                "commit_mode": ctx.commit_mode,
            },
        )
        task = asyncio.create_task(
            self._run(
                ctx, thread_id, run_id, lock_key, initial, decision, thinking, publish
            )
        )
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return Replay(start.id, include_cursor=True, viewer_run=viewer_run)

    async def _run(
        self,
        ctx: ToolContext,
        thread_id: UUID,
        run_id: UUID,
        lock_key: str,
        initial: CollabAgentState,
        decision: OutlineDecision | None,
        thinking: bool | None,
        publish: Callable[[StreamEventType, object], Awaitable[Any]],
    ) -> None:
        try:
            config = merge_configs(
                checkpoint_config(workspace_id(ctx.principal), thread_id),
                ctx.config(),
                {"configurable": {"thinking": thinking, "collab_run_id": run_id}},
            )
            graph = self._graph(
                ctx.principal, thread_id, ctx.principal.ws_role == "ws_viewer"
            )
            data = (
                Command(resume=decision.model_dump(mode="json"))
                if decision
                else {"snapshot": initial.model_dump(mode="json")}
            )
            previous = initial
            partial: dict[str, AIMessageChunk] = {}
            async with asyncio.timeout(_RUN_TIMEOUT):
                async for part in graph.astream(
                    data,
                    config=config,
                    stream_mode=["values", "messages", "custom"],
                    subgraphs=True,
                    version="v2",
                    durability="sync",
                ):
                    if part["type"] == "messages":
                        message, metadata = part["data"]
                        if (
                            isinstance(message, AIMessageChunk)
                            and message.id
                            and message.content
                        ):
                            await publish(
                                "messages",
                                [
                                    _wire_message(message),
                                    {"langgraph_node": metadata.get("langgraph_node")},
                                ],
                            )
                            chunk = (
                                partial[message.id] + message
                                if message.id in partial
                                else message
                            )
                            partial[message.id] = chunk
                            if chunk.content:
                                await publish(
                                    "messages/partial", [_wire_message(chunk)]
                                )
                    elif part["type"] == "custom" and not part["ns"]:
                        await publish("custom", part["data"])
                    elif part["type"] == "values" and not part["ns"]:
                        snapshot = CollabAgentState.model_validate(
                            part["data"]["snapshot"]
                        )
                        _set_interrupts(snapshot, part["interrupts"])
                        await self._publish_snapshot(snapshot, previous, publish)
                        previous = snapshot
            await publish("end", None)
        except (Exception, asyncio.CancelledError) as exc:
            if isinstance(exc, (AuthError, GlobalChatModelError)):
                error = {"error": exc.code, "message": exc.detail}
                if isinstance(exc, GlobalChatModelError):
                    error["status"] = exc.status_code
            else:
                error = {"error": "RUN_FAILED", "message": "Agent run failed"}
                log.warning("Agent run failed", thread_id=str(thread_id), exc_info=True)
            try:
                await publish("error", error)
            except Exception:
                log.warning(
                    "Could not publish run failure",
                    thread_id=str(thread_id),
                    exc_info=True,
                )
        finally:
            try:
                await self.unlock(lock_key, run_id)
            except Exception:
                log.warning(
                    "Could not release run lock",
                    thread_id=str(thread_id),
                    exc_info=True,
                )

    @staticmethod
    async def _publish_snapshot(
        state: CollabAgentState,
        previous: CollabAgentState,
        publish: Callable[[StreamEventType, object], Awaitable[Any]],
    ) -> None:
        current = state.model_dump(mode="json", exclude={"graph_interrupts"})
        before = previous.model_dump(mode="json", exclude={"graph_interrupts"})
        updates = {key: value for key, value in current.items() if value != before[key]}
        if updates:
            await publish("updates", {state.agent_mode: updates})
        for field, kind in (
            ("interrupt", "interrupt"),
            ("pending_doc_ops", "doc_ops"),
            ("review_findings", "review_findings"),
            ("todos", "todos"),
        ):
            if field in updates:
                await publish("custom", {"kind": kind, field: updates[field]})
        for message in state.messages[len(previous.messages) :]:
            if message.type == "ai":
                await publish("messages/complete", [message.model_dump(mode="json")])
        await publish("values", current)
        if state.graph_interrupts:
            interrupts = [
                item.model_dump(mode="json") for item in state.graph_interrupts
            ]
            await publish("updates", {"__interrupt__": interrupts})
            # The SDK merges interrupt frames into the last values snapshot.
            await publish("values", current | {"__interrupt__": interrupts})

    async def close(self) -> None:
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)


def _wire_message(message: AIMessage) -> dict[str, Any]:
    return StreamMessage(type="ai", id=message.id, content=message.content).model_dump(
        mode="json"
    )
