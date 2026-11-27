"""Transport shared by native LangChain clients and rerank. Meter actual wire requests."""

import asyncio
import json
from collections.abc import Awaitable, Callable
from time import monotonic
from uuid import uuid4

import httpx
from redis.asyncio import Redis

from .model_slots import StoredSlot
from .observability.tracing import inject_trace_headers

_ACQUIRE = """
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[3])
redis.call('PEXPIREAT', KEYS[1], redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')[2])
return 1
"""


class MeteredStream(httpx.AsyncByteStream):
    def __init__(self, response, finish, deadline):
        self.response = response
        self.finish = finish
        self.deadline = deadline
        self.usage = {}
        self.closed = False

    async def __aiter__(self):
        lines = self.response.aiter_lines()
        try:
            while True:
                async with asyncio.timeout_at(self.deadline):
                    line = await anext(lines, None)
                if line is None:
                    break
                if line.startswith("data:"):
                    try:
                        event = json.loads(line[5:])
                        self.usage.update(event.get("usage") or {})
                    except ValueError:
                        pass
                yield (line + "\n").encode()
        finally:
            await self.aclose()

    async def aclose(self):
        if not self.closed:
            self.closed = True
            try:
                await self.response.aclose()
            finally:
                await self.finish(self.usage)


class SlotTransport(httpx.AsyncBaseTransport):
    def __init__(
        self,
        upstream: httpx.AsyncClient,
        redis: Redis,
        key: str,
        slot: StoredSlot,
        record: Callable[[dict, int, int], Awaitable[None]],
    ):
        self.upstream = upstream
        self.redis = redis
        self.key = key
        self.slot = slot
        self.record = record

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        start = monotonic()
        token = uuid4().hex
        seconds = self.slot.timeout_seconds
        status = 500

        async def finish(usage):
            try:
                await self.redis.zrem(self.key, token)
            finally:
                await self.record(usage, int((monotonic() - start) * 1000), status)

        while not await self.redis.execute_command(
            "EVAL",
            _ACQUIRE,
            1,
            self.key,
            self.slot.max_concurrency,
            (seconds + 10) * 1000,
            token,
        ):
            if monotonic() - start >= min(seconds, 5):
                await self.record({}, int((monotonic() - start) * 1000), 429)
                return httpx.Response(
                    429, json={"error": {"message": "Model slot is busy"}}
                )
            await asyncio.sleep(0.05)

        usage = {}
        stream = None
        response = None
        try:
            deadline = asyncio.get_running_loop().time() + seconds
            async with asyncio.timeout_at(deadline):
                request.headers.update(inject_trace_headers())
                response = await self.upstream.send(
                    request, stream=True, follow_redirects=False
                )
                status = response.status_code
                headers = response.headers.copy()
                headers.pop("content-encoding", None)
                headers.pop("content-length", None)
                if response.headers.get("content-type", "").startswith(
                    "text/event-stream"
                ):
                    stream = MeteredStream(response, finish, deadline)
                    return httpx.Response(status, headers=headers, stream=stream)
                body = await response.aread()
                if response.is_success:
                    usage = response.json().get("usage") or {}
                return httpx.Response(status, headers=headers, content=body)
        finally:
            if stream is None:
                try:
                    if response is not None:
                        await response.aclose()
                finally:
                    await finish(usage)


class SyncSlotTransport(httpx.BaseTransport):
    """Forward synchronous LangChain worker calls to the service's async I/O loop."""

    def __init__(self, transport: SlotTransport):
        self.transport = transport
        self.loop = asyncio.get_running_loop()

    def handle_request(self, request):
        async def send():
            response = await self.transport.handle_async_request(request)
            try:
                return httpx.Response(
                    response.status_code,
                    headers=response.headers,
                    content=await response.aread(),
                )
            finally:
                await response.aclose()

        try:
            current = asyncio.get_running_loop()
        except RuntimeError:
            current = None
        if current is self.loop or not self.loop.is_running():
            raise RuntimeError("Use the async model API on the service event loop")
        request.read()
        return asyncio.run_coroutine_threadsafe(send(), self.loop).result()
