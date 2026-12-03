import asyncio
import json
import logging
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from langchain_openai import OpenAIEmbeddings
from openai import APITimeoutError, BadRequestError
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from pydantic import BaseModel, ValidationError
from shared_py.ai_hub import ModelHub
from shared_py.config import KbSettings
from shared_py.model_slots import KbSlotType, SlotConfig, StoredSlot
from shared_py.model_transport import _ACQUIRE, _RENEW, SyncSlotTransport


class Answer(BaseModel):
    answer: str


@pytest.fixture
async def model_stub(monkeypatch):
    requests = []
    usage = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
    error_response = None
    header_delay = 0.0

    async def respond(request):
        body = json.loads(request.content)
        requests.append((request, body))
        if header_delay:
            await asyncio.sleep(header_delay)
        if error_response is not None:
            return error_response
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
            result = {
                "data": [
                    {
                        "index": i,
                        "embedding": [
                            float(doc.removeprefix("doc-"))
                            if doc.startswith("doc-")
                            else 1.0,
                            0.0,
                        ],
                    }
                    for i, doc in enumerate(body["input"])
                ]
            }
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

        def configure(
            slot_type,
            provider,
            url="http://stub/v1",
            *,
            error=None,
            delay=0.0,
            timeout_seconds=120,
            **extra,
        ):
            nonlocal error_response, header_delay
            error_response = error
            header_delay = delay
            slot = StoredSlot(
                slot_type=slot_type,
                provider=provider,
                slot_key="test",
                model_name="mock",
                base_url=url,
                timeout_seconds=timeout_seconds,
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


@pytest.mark.parametrize(
    "options", [{}, {"send_dimensions": True}, {"send_dimensions": False}]
)
async def test_embeddings_wire(model_stub, options):
    configure, requests = model_stub
    hub = configure("embedding", "vllm", dimensions=2, **options)
    model = await hub.get_embeddings()
    sample = r"中文公式 $\frac{a}{b}$"
    assert await model.aembed_query(sample) == [1.0, 0.0]
    request, body = requests[0]
    assert request.url.path == "/v1/embeddings"
    assert body["input"] == [sample]
    if options.get("send_dimensions", True):
        assert body["dimensions"] == 2
    else:
        assert "dimensions" not in body


@pytest.mark.parametrize(
    ("options", "sizes"),
    [
        ({}, [10, 10, 1]),
        ({"batch_size": 10}, [10, 10, 1]),
        ({"batch_size": 8}, [8, 8, 5]),
    ],
)
async def test_embeddings_batch_in_input_order(model_stub, options, sizes):
    configure, requests = model_stub
    hub = configure("embedding", "vllm", **options)
    model = await hub.get_embeddings()
    texts = [f"doc-{i}" for i in range(21)]
    assert await model.aembed_documents(texts) == [[float(i), 0.0] for i in range(21)]
    assert [request.url.path for request, _ in requests] == ["/v1/embeddings"] * 3
    assert [len(body["input"]) for _, body in requests] == sizes
    assert [doc for _, body in requests for doc in body["input"]] == texts


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("batch_size", 0),
        ("batch_size", -1),
        ("batch_size", 257),
        ("batch_size", True),
        ("batch_size", "10"),
        ("send_dimensions", "true"),
        ("send_dimensions", 1),
    ],
)
def test_invalid_embedding_options(key, value):
    message = (
        "batch_size must be an integer between 1 and 256"
        if key == "batch_size"
        else "send_dimensions must be boolean"
    )
    with pytest.raises(ValidationError, match=message):
        SlotConfig[KbSlotType](
            slot_type="embedding",
            provider="vllm",
            model_name="mock",
            extra_config={key: value},
        )


async def test_resolve_embeddings_returns_slot_and_builds_sync_client_on_use(
    model_stub, monkeypatch
):
    configure, _ = model_stub
    hub = configure("embedding", "vllm", "http://stub/v1/", dimensions=2, batch_size=8)
    sync_transport = Mock(wraps=SyncSlotTransport)
    monkeypatch.setattr("shared_py.ai_hub.SyncSlotTransport", sync_transport)
    actor = uuid4()
    model, slot = await hub.resolve_embeddings("test", actor_user_id=actor)
    assert isinstance(model, OpenAIEmbeddings)
    assert isinstance(slot, StoredSlot)
    assert isinstance(hub.slot, AsyncMock)
    hub.slot.assert_awaited_once_with("test", "embedding")
    assert slot is hub.slot.return_value
    assert hub.embedding_space_fingerprint(slot) == {
        "provider": "vllm",
        "base_url": "http://stub/v1",
        "model_name": "mock",
        "dimensions": 2,
        "send_dimensions": True,
    }
    assert await model.aembed_query("ping") == [1.0, 0.0]
    sync_transport.assert_not_called()
    assert await asyncio.to_thread(model.embed_query, "ping") == [1.0, 0.0]
    sync_transport.assert_called_once()
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    assert all(call.args[0].actor_user_id == actor for call in add.call_args_list)


async def test_embeddings_error_is_audited_and_logged_once(model_stub, caplog):
    configure, requests = model_stub
    error = httpx.Response(
        400,
        json={
            "error": {
                "message": "Rejected Bearer token-123 and sk-fake_key. " + "x" * 300
            },
            "message": "fallback message",
        },
    )
    hub = configure("embedding", "vllm", error=error)
    model = await hub.get_embeddings()
    with caplog.at_level(logging.INFO, logger="httpx"), pytest.raises(BadRequestError):
        await model.aembed_query("ping")
    assert len(requests) == 1
    logs = [
        record.getMessage()
        for record in caplog.records
        if record.name == "httpx" and record.getMessage().startswith("HTTP Request:")
    ]
    assert logs == [
        'HTTP Request: POST http://stub/v1/embeddings "HTTP/1.1 400 Bad Request"'
    ]
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    add.assert_called_once()
    details = add.call_args.args[0].details
    assert details["status"] == 400
    assert len(details["error_summary"]) == 256
    assert details["error_summary"].startswith("Rejected [redacted] and [redacted]. ")
    assert "token-123" not in details["error_summary"]
    assert "sk-fake_key" not in details["error_summary"]


@pytest.mark.parametrize(
    ("body", "summary"),
    [
        ({"json": {"message": "message"}}, "message"),
        ({"json": {"detail": "detail"}}, "detail"),
        ({"json": {"code": "invalid_request"}}, "invalid_request"),
        (
            {"text": "Invalid API key=provider-key\nTry again."},
            "Invalid [redacted] Try again.",
        ),
    ],
)
async def test_embedding_error_summary_fallbacks(model_stub, body, summary):
    configure, _ = model_stub
    hub = configure("embedding", "vllm", error=httpx.Response(400, **body))
    model = await hub.get_embeddings()
    with pytest.raises(BadRequestError):
        await model.aembed_query("ping")
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    assert add.call_args.args[0].details["error_summary"] == summary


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
    assert "error_summary" not in record.details


class DelayedStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[tuple[float, bytes]]):
        self.chunks = chunks
        self.closed = False

    async def __aiter__(self):
        for delay, chunk in self.chunks:
            await asyncio.sleep(delay)
            yield chunk

    async def aclose(self):
        self.closed = True


def sse_response(stream: DelayedStream) -> httpx.Response:
    return httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=stream
    )


_CHUNK = (
    b'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"yes"}}],'
    b'"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n'
)


async def test_active_stream_outlives_request_deadline_and_renews_slot(
    model_stub, monkeypatch
):
    monkeypatch.setenv("LANGCHAIN_OPENAI_STREAM_CHUNK_TIMEOUT_S", "0.2")
    configure, requests = model_stub
    stream = DelayedStream([(0.45, _CHUNK)] * 9 + [(0, b"data: [DONE]\n\n")])
    hub = configure("chat", "dashscope", error=sse_response(stream), timeout_seconds=1)
    model = await hub.get_chat_model("test")

    chunks = [chunk async for chunk in model.astream("ping")]

    assert "".join(chunk.content for chunk in chunks) == "yes" * 9
    assert requests[0][0].extensions["timeout"]["read"] is None
    acquire, renew, *_ = hub.redis.execute_command.await_args_list
    _, script, _, key, _, lease_ms, token = acquire.args
    assert script == _ACQUIRE
    assert renew.args == ("EVAL", _RENEW, 1, key, lease_ms, token)
    hub.redis.zrem.assert_awaited_once_with(key, token)
    assert stream.closed
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    add.assert_called_once()
    assert add.call_args.args[0].details["total_tokens"] == 7


async def test_idle_stream_times_out_and_releases_slot_with_partial_usage(model_stub):
    configure, _ = model_stub
    stream = DelayedStream([(0, _CHUNK), (30, _CHUNK)])
    hub = configure("chat", "dashscope", error=sse_response(stream), timeout_seconds=1)
    model = await hub.get_chat_model("test")
    chunks = []

    with pytest.raises(APITimeoutError) as error:
        async for chunk in model.astream("ping"):
            chunks.append(chunk.content)

    sdk_error = error.value.__cause__
    assert isinstance(sdk_error, APITimeoutError)
    assert isinstance(sdk_error.__cause__, httpx.ReadTimeout)
    assert str(sdk_error.__cause__) == "Model stream idle timeout"
    assert chunks == ["yes"]
    assert stream.closed
    hub.redis.zrem.assert_awaited_once()
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    add.assert_called_once()
    assert add.call_args.args[0].details["total_tokens"] == 7
    assert add.call_args.args[0].details["error_summary"] == "Model stream idle timeout"


@pytest.mark.parametrize("phase", ["headers", "non-streaming body"])
async def test_model_response_deadline_remains_in_effect(model_stub, phase):
    configure, _ = model_stub
    stream = DelayedStream([(0.6, b"{"), (0.6, b"}")])
    response = httpx.Response(
        200, headers={"content-type": "application/json"}, stream=stream
    )
    hub = configure(
        "chat",
        "dashscope",
        error=response,
        delay=30 if phase == "headers" else 0,
        timeout_seconds=1,
    )
    model = await hub.get_chat_model("test")

    with pytest.raises(APITimeoutError) as error:
        await model.ainvoke("ping")

    assert error.value.request.url.path == "/v1/chat/completions"
    assert stream.closed == (phase == "non-streaming body")
    hub.redis.zrem.assert_awaited_once()
    add = hub.sessions.begin.return_value.__aenter__.return_value.add
    add.assert_called_once()
    assert add.call_args.args[0].details["error_summary"] == "Model response timeout"
