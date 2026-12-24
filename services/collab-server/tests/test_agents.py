import json
from collections.abc import Iterator, Sequence
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from collab_server.agents import modes
from collab_server.agents.tools import (
    WRITE_TOOLS,
    ToolContext,
    ToolServices,
    build_tools_for_principal,
    run_sandbox_script,
)
from collab_server.kb_client import ClaimInput, KBClient
from collab_server.sandbox import SandboxResult
from langchain_core.callbacks import CallbackManagerForLLMRun
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, BaseMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langchain_core.utils.function_calling import convert_to_openai_tool
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import AuthError
from shared_py.schemas.stream import CollabAgentState, StreamMessage

PARA = "AA000000"
OP = {
    "op": "replace_paragraph",
    "op_id": "model-id",
    "para_id": PARA,
    "text": "Revised text",
}
FORBIDDEN_TOOLS = {
    "ls",
    "read_file",
    "write_file",
    "edit_file",
    "glob",
    "grep",
    "execute",
    "task",
}


class DeterministicModel(BaseChatModel):
    role: str
    selected_output: str | None = None

    @property
    def _llm_type(self) -> str:
        return "collab-test"

    def bind_tools(self, tools: Sequence, **kwargs: Any):
        names = {convert_to_openai_tool(tool)["function"]["name"] for tool in tools}
        assert not (names & FORBIDDEN_TOOLS), names
        if self.role == "ws_viewer":
            assert not (names & {tool.name for tool in WRITE_TOOLS}), names
        self.selected_output = next(
            iter(names & {"OutlinePlan", "DraftOperations", "ReviewOutput"}), None
        )
        return self

    def _reply(self, messages: list[BaseMessage]) -> AIMessage:
        structured = {
            "OutlinePlan": {
                "outline_markdown": "# Draft outline",
                "todos": [
                    {"id": "todo", "title": "Gather sources", "status": "pending"}
                ],
            },
            "DraftOperations": {"ops": [OP]},
            "ReviewOutput": {
                "findings": [
                    {
                        "dimension": "language",
                        "para_id": PARA,
                        "severity": "low",
                        "reason": "Spelling",
                        "doc_op": OP,
                    },
                    {
                        "dimension": "logic",
                        "para_id": PARA,
                        "severity": "medium",
                        "reason": "Missing premise",
                    },
                ],
                "claims": [
                    {
                        "claim_id": "claim-1",
                        "text": "The threshold is 45 dB",
                        "para_id": PARA,
                    }
                ],
            },
        }
        if self.selected_output:
            return AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": self.selected_output,
                        "id": uuid4().hex,
                        "args": structured[self.selected_output],
                    }
                ],
            )
        if any(m.content == "Read stored outline with a tool" for m in messages):
            if isinstance(messages[-1], ToolMessage):
                return AIMessage(content=messages[-1].content)
            return AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "read_memory_file",
                        "id": "read-outline",
                        "args": {"path": "/outline.md"},
                    }
                ],
            )
        text = (
            "Research notes [1]"
            if any("kb_answer" in str(m.content) for m in messages)
            else "Academic discussion"
        )
        return AIMessage(content=text)

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        return ChatResult(generations=[ChatGeneration(message=self._reply(messages))])

    def _stream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> Iterator[ChatGenerationChunk]:
        result = self._reply(messages)
        if result.tool_calls:
            yield ChatGenerationChunk(
                message=AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "name": call["name"],
                            "id": call["id"],
                            "args": json.dumps(call["args"]),
                            "index": index,
                        }
                        for index, call in enumerate(result.tool_calls)
                    ],
                )
            )
        else:
            content = str(result.content)
            for text in (content[:6], content[6:]):
                yield ChatGenerationChunk(message=AIMessageChunk(content=text))


def principal(role: str) -> PrincipalContext:
    return PrincipalContext(uuid4(), "reviewer", "researcher", uuid4(), role)


def tool_context(role: str, *, sandbox=None) -> ToolContext:
    services = ToolServices(Mock(), Mock(), Mock(), Mock(), sandbox or Mock())
    return ToolContext(
        principal(role),
        uuid4(),
        1,
        "test-request",
        None,
        None,
        "live_preview",
        services,
    )


@pytest.mark.parametrize(
    ("ops", "summary", "expected_count", "expected_reply"),
    [
        ([OP], " 已生成英文标题修订。 ", 1, "已生成英文标题修订。"),
        ([], "请提供英文标题。", 0, "请提供英文标题。"),
        (
            [OP],
            None,
            1,
            "已生成 1 条文档修订建议，可在文档中查看或到「审阅」逐条处理。",
        ),
        (
            [OP, OP | {"para_id": "AA000001"}],
            "已生成两条修订建议。",
            1,
            (
                "已生成 1 条文档修订建议，可在文档中查看或到「审阅」逐条处理。"
                "另有 1 条建议因未找到目标段落而跳过。"
            ),
        ),
        (
            [OP | {"para_id": "AA000001"}],
            "已生成英文标题修订。",
            0,
            "未找到可修改的目标段落，请指明要修改的标题或段落。",
        ),
    ],
)
async def test_drafting_replies_with_summary_or_valid_operation_count(
    monkeypatch, ops, summary, expected_count, expected_reply
):
    model = DeterministicModel(role="ws_editor")
    config = tool_context("ws_editor").config()
    request = StreamMessage(id="request", type="human", content="请把标题改成英文")
    state = CollabAgentState(agent_mode="drafting", messages=[request])
    reference = {"document": {"paragraphs": [{"para_id": PARA}]}}
    draft = modes.DraftOperations.model_validate({"ops": ops, "summary": summary})
    monkeypatch.setattr(modes, "_context", AsyncMock(return_value=reference))
    monkeypatch.setattr(modes, "_drafting_evidence", AsyncMock())
    monkeypatch.setattr(modes, "_model_result", AsyncMock(return_value=(draft, None)))

    result = await modes.run_mode(model, state, config, uuid4())

    assert len(result.pending_doc_ops) == expected_count
    assert all(
        op.para_id == PARA and op.op_id != OP["op_id"] for op in result.pending_doc_ops
    )
    assert len(result.messages) == 2 and result.messages[0] == request
    reply = result.messages[-1]
    assert reply.type == "ai" and reply.id and reply.content == expected_reply


@pytest.mark.parametrize(
    ("confirmed", "expected"), [(False, "# Workspace"), (True, "# Local")]
)
async def test_drafting_uses_only_confirmed_local_outline(
    monkeypatch, confirmed, expected
):
    config = tool_context("ws_viewer").config()
    state = CollabAgentState(
        agent_mode="drafting", outline_markdown="# Local", outline_confirmed=confirmed
    )
    memory = Mock(ainvoke=AsyncMock(return_value="# Workspace"))
    monkeypatch.setattr(modes, "read_memory_file", memory)
    monkeypatch.setattr(
        modes, "search_user_preferences", Mock(ainvoke=AsyncMock(return_value=[]))
    )
    search = AsyncMock(return_value={"items": []})
    monkeypatch.setattr(modes, "search_kb", Mock(ainvoke=search))

    reference = await modes._context(state, config)
    await modes._drafting_evidence(state, config, reference)

    assert reference["/outline.md"] == expected
    search.assert_awaited_once_with({"query": expected}, config=config)


async def test_drafting_search_uses_only_request_and_document_context(monkeypatch):
    config = tool_context("ws_editor").config()
    state = CollabAgentState(
        agent_mode="drafting",
        messages=[StreamMessage(type="human", content="补充参考文献")],
    )
    reference = {
        "/outline.md": "# 城市研究",
        "document": {"paragraphs": [{"heading_level": 1, "text": "公共交通"}]},
    }
    search = AsyncMock(return_value={"items": []})
    monkeypatch.setattr(modes, "search_kb", Mock(ainvoke=search))

    await modes._drafting_evidence(state, config, reference)

    search.assert_awaited_once_with(
        {"query": "补充参考文献\n# 城市研究\n公共交通"}, config=config
    )


async def test_drafting_returns_text_reply_without_operations(monkeypatch):
    model = DeterministicModel(role="ws_editor")
    config = tool_context("ws_editor").config()
    request = StreamMessage(id="request", type="human", content="just say hi to me")
    response = StreamMessage(id="response", type="ai", content="Hi!")
    state = CollabAgentState(
        agent_mode="drafting", messages=[request], pending_doc_ops=[OP]
    )
    monkeypatch.setattr(modes, "_context", AsyncMock(return_value={}))
    monkeypatch.setattr(modes, "_drafting_evidence", AsyncMock())
    monkeypatch.setattr(
        modes, "_model_result", AsyncMock(return_value=(None, response))
    )

    result = await modes.run_mode(model, state, config, uuid4())

    assert result.pending_doc_ops == []
    assert result.messages == [request, response]


async def test_drafting_raises_without_operations_or_text_reply(monkeypatch):
    model = DeterministicModel(role="ws_editor")
    config = tool_context("ws_editor").config()
    request = StreamMessage(id="request", type="human", content="Revise the title")
    state = CollabAgentState(agent_mode="drafting", messages=[request])
    monkeypatch.setattr(modes, "_context", AsyncMock(return_value={}))
    monkeypatch.setattr(modes, "_drafting_evidence", AsyncMock())
    monkeypatch.setattr(modes, "_model_result", AsyncMock(return_value=(None, None)))

    with pytest.raises(
        ValueError, match="^Drafting returned no structured operations$"
    ):
        await modes.run_mode(model, state, config, uuid4())


async def test_tool_allowlist_and_injected_identity():
    viewer = tool_context("ws_viewer")
    editor = tool_context("ws_editor")
    writer_tools = build_tools_for_principal(editor.principal, "drafting")
    assert {t.name for t in writer_tools} - {
        t.name for t in build_tools_for_principal(viewer.principal, "drafting")
    } == {t.name for t in WRITE_TOOLS}
    for tool in writer_tools:
        schema = convert_to_openai_tool(tool)["function"]["parameters"]
        assert {
            "config",
            "principal",
            "lease_token",
            "document_id",
            "workspace_id",
            "user_id",
            "ws_role",
        }.isdisjoint(schema["properties"])
    arguments = {
        "write_memory_file": {"path": "/outline.md", "content_markdown": "# Outline"},
        "apply_document_ops": {"ops": [OP]},
        "record_user_preference": {"key": "spelling", "content_markdown": "English"},
        "run_sandbox_script": {"source": "print(21 * 2)"},
    }
    for tool in WRITE_TOOLS:
        with pytest.raises(AuthError) as denied:
            await tool.ainvoke(
                arguments[tool.name]
                | {"ws_role": "ws_owner", "user_id": str(editor.principal.user_id)},
                config=viewer.config(),
            )
        assert denied.value.status_code == 403


async def test_sandbox_tool_delegates_without_trusting_model_input():
    class Sandbox:
        async def execute_script(self, location, source, *, trusted=False):
            assert location.is_dir() and not list(location.iterdir())
            assert source == "print(21 * 2)" and not trusted
            return SandboxResult(0, b"42\n", b"", False, False)

    result = await run_sandbox_script.ainvoke(
        {"source": "print(21 * 2)"},
        config=tool_context("ws_owner", sandbox=Sandbox()).config(),
    )
    assert result == {
        "stdout": "42\n",
        "stderr": "",
        "returncode": 0,
        "timed_out": False,
        "output_truncated": False,
    }


async def test_kb_client_transmits_trace_and_degrades():
    called = []
    trace = "00-" + "a" * 32 + "-" + "b" * 16 + "-01"

    def respond(request: httpx.Request):
        called.append(request.url.path)
        assert request.headers["X-KB-API-Key"] == "key"
        assert request.headers["X-Caller-Trace"] == "request-1"
        assert request.headers["traceparent"] == trace
        if request.url.path.endswith("/verify-claims"):
            assert json.loads(request.content) == {
                "claims": [{"claim_id": "1", "text": "A claim"}]
            }
            return httpx.Response(200, json={"results": [], "latency_ms": 1.0})
        if request.url.path.endswith("/retrieve"):
            return httpx.Response(
                200, json={"items": [], "channel_status": {"keyword": "ok"}}
            )
        raise httpx.ConnectError("Offline", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
        client = KBClient(http, "http://kb/", "key")
        assert (
            await client.retrieve("query", 8, request_id="request-1", traceparent=trace)
        ).channel_status == {"keyword": "ok"}
        assert (
            await client.qa("query", 8, request_id="request-1", traceparent=trace)
        ).degraded
        assert not (
            await client.verify_claims(
                [ClaimInput(claim_id="1", text="A claim")],
                request_id="request-1",
                traceparent=trace,
            )
        ).degraded
        missing = KBClient(http, "http://kb", "")
        assert "not configured" in (
            (
                await missing.qa("query", 8, request_id="request-1", traceparent=trace)
            ).reason
            or ""
        )
    assert called == [
        "/open/v1/kb/retrieve",
        "/open/v1/kb/qa",
        "/open/v1/kb/verify-claims",
    ]
