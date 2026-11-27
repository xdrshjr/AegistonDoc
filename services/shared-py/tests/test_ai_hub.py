import asyncio
import json
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from pydantic import BaseModel
from shared_py.ai_hub import ModelHub
from shared_py.config import KbSettings
from shared_py.model_slots import StoredSlot


class Answer(BaseModel):
    answer: str


@pytest.fixture
async def model_stub(monkeypatch):
    requests = []
    usage = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}

    async def respond(request):
        body = json.loads(request.content)
        requests.append((request, body))
        path = request.url.path
        if body.get("stream"):
            chunks = [
                {
                    "choices": [
                        {"index": 0, "delta": {"role": "assistant", "content": "yes"}}
                    ]
                },
                {"choices": [], "usage": usage},
            ]
            events = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=events + "data: [DONE]\n\n",
            )
        if path.endswith("/chat/completions"):
            content = '{"answer":"yes"}' if "response_format" in body else "yes"
            result = {
                "model": "mock",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": content},
                        "finish_reason": "stop",
                    }
                ],
            }
        elif path.endswith("/embeddings"):
            result = {"data": [{"index": 0, "embedding": [1.0, 0.0]}]}
        else:
            result = {
                "results": [
                    {"index": 0, "relevance_score": 0.1},
                    {"index": 1, "relevance_score": 0.9},
                ]
            }
            if path.endswith("/reranks"):
                result = {"output": result}
        return httpx.Response(200, json={**result, "usage": usage})

    redis = AsyncMock()
    redis.execute_command.return_value = 1
    sessions = Mock()
    sessions.begin.return_value = AsyncMock()
    sessions.begin.return_value.__aenter__.return_value.add = Mock()
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as upstream:
        hub = ModelHub(
            KbSettings(dashscope_api_key="mock", openai_compatible_api_key="mock"),
            sessions,
            redis,
            upstream,
        )

        def configure(slot_type, provider, url="http://stub/v1", **extra):
            slot = StoredSlot(
                slot_type=slot_type,
                provider=provider,
                slot_key="test",
                model_name="mock",
                base_url=url,
                extra_config=extra,
            )
            monkeypatch.setattr(hub, "slot", AsyncMock(return_value=slot))
            return hub

        yield configure, requests


@pytest.mark.parametrize("provider", ["dashscope", "vllm", "openai_compatible"])
@pytest.mark.parametrize("thinking", [True, False, None])
async def test_chat_wire(model_stub, provider, thinking):
    configure, requests = model_stub
    hub = configure("chat", provider, enable_thinking=True, extra_body={"custom": 1})
    model = await hub.get_chat_model("test", thinking=thinking)
    assert (await model.ainvoke("hello")).content == "yes"
    assert (await asyncio.to_thread(model.invoke, "hello")).content == "yes"
    assert await model.with_structured_output(Answer).ainvoke("hello") == Answer(
        answer="yes"
    )
    expected = thinking if thinking is not None else True
    for request, body in requests:
        assert request.url.path == "/v1/chat/completions"
        assert body["custom"] == 1
        assert body.get("enable_thinking") is (
            expected if provider == "dashscope" else None
        )
        assert body.get("chat_template_kwargs") == (
            {"enable_thinking": expected} if provider == "vllm" else None
        )


async def test_embeddings_wire(model_stub):
    configure, requests = model_stub
    hub = configure("embedding", "vllm", dimensions=2)
    model = await hub.get_embeddings()
    sample = r"中文公式 $\frac{a}{b}$"
    assert await model.aembed_query(sample) == [1.0, 0.0]
    request, body = requests[0]
    assert request.url.path == "/v1/embeddings"
    assert body["input"] == [sample] and body["dimensions"] == 2


@pytest.mark.parametrize(
    ("provider", "url", "path"),
    [
        ("dashscope", "http://stub/api", "/api/reranks"),
        ("vllm", "http://stub", "/v1/rerank"),
        ("openai_compatible", "http://stub/v1/", "/v1/rerank"),
    ],
)
async def test_rerank_wire(model_stub, provider, url, path):
    configure, requests = model_stub
    hub = configure("rerank", provider, url)
    tracer = TracerProvider().get_tracer(__name__)
    with tracer.start_as_current_span("caller"):
        tid = trace.get_current_span().get_span_context().trace_id
        items = await hub.rerank("query", ["a", "b"], top_n=1)
    assert [item.model_dump() for item in items] == [
        {"index": 1, "relevance_score": 0.9, "document": "b"}
    ]
    request, body = requests[0]
    assert request.url.path == path
    assert request.headers["traceparent"].split("-")[1] == format(tid, "032x")
    assert body.get("input", body)["documents"] == ["a", "b"]


async def test_stream_releases_lease_and_records_usage(model_stub):
    configure, _ = model_stub
    hub = configure("vl", "dashscope")
    model = await hub.get_chat_model("vision")
    chunks = [chunk async for chunk in model.astream("ping")]
    assert "".join(chunk.content for chunk in chunks) == "yes"
    hub.redis.zrem.assert_awaited_once()
    record = hub.sessions.begin.return_value.__aenter__.return_value.add.call_args.args[
        0
    ]
    assert record.details["total_tokens"] == 7 and record.actor_type == "system"
