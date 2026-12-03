"""Transport shared by native LangChain clients and rerank. Meter actual wire requests."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Mapping
from time import monotonic
from typing import Protocol
from uuid import uuid4

import httpx
from redis.asyncio import Redis
from redis.exceptions import RedisError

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

_RENEW = """
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
local expires = redis.call('ZSCORE', KEYS[1], ARGV[2])
if not expires or tonumber(expires) <= now then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[1]), ARGV[2])
redis.call('PEXPIREAT', KEYS[1], redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')[2])
return 1
"""

_CREDENTIAL = re.compile(
    r"""(?ix)
    \bbearer\s+[a-z0-9._~+/\-=]+
    | \bsk-[a-z0-9_-]+
    | \b(?:api[-_ ]?key|access[-_ ]?token|password|secret)["']?\s*[:=]\s*["']?
        [^\s"'&,;<>{}]+
    """
)
ERROR_SUMMARY_EXTENSION = "model_slot.error_summary"


class _ErrorRequest(Protocol):
    @property
    def url(self) -> object: ...

    @property
    def headers(self) -> Mapping[str, str]: ...


def redact_error_message(message: str, request: _ErrorRequest | None = None) -> str:
    if request is not None:
        message = message.replace(str(request.url), "[redacted]")
        scheme, _, credential = request.headers.get("Authorization", "").partition(" ")
        if scheme.lower() == "bearer" and credential:
            message = message.replace(credential, "[redacted]")
    redacted = _CREDENTIAL.sub("[redacted]", message)
    printable = "".join(char if char.isprintable() else " " for char in redacted)
    return " ".join(printable.split())[:256]


def upstream_error_summary(body: str, request: _ErrorRequest) -> str:
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        message = body
    else:
        error = payload.get("error") if isinstance(payload, dict) else None
        fields = (
            (
                error.get("message") if isinstance(error, dict) else error,
                payload.get("message"),
                payload.get("detail"),
                payload.get("code"),
                error.get("code") if isinstance(error, dict) else None,
            )
            if isinstance(payload, dict)
            else ()
        )
        message = next(
            (
                str(value)
                for value in fields
                if type(value) is int or isinstance(value, str) and value.strip()
            ),
            "",
        )
    return redact_error_message(message, request)


class MeteredStream(httpx.AsyncByteStream):
    def __init__(self, response, finish, chunk_timeout, renew_lease):
        self.response = response
        self.finish = finish
        self.chunk_timeout = chunk_timeout
        self.lease = asyncio.create_task(renew_lease())
        self.usage = {}
        self.error_summary = None
        self.closed = False

    async def __aiter__(self):
        lines = self.response.aiter_lines()
        try:
            while True:
                if self.lease.done():
                    self.lease.result()
                try:
                    async with asyncio.timeout(self.chunk_timeout):
                        line = await anext(lines, None)
                except TimeoutError as exc:
                    raise httpx.ReadTimeout(
                        "Model stream idle timeout", request=self.response.request
                    ) from exc
                if self.lease.done():
                    self.lease.result()
                if line is None:
                    break
                if line.startswith("data:"):
                    try:
                        event = json.loads(line[5:])
                        self.usage.update(event.get("usage") or {})
                    except ValueError:
                        pass
                yield (line + "\n").encode()
        except httpx.RequestError as exc:
            self.error_summary = redact_error_message(str(exc), self.response.request)
            raise
        finally:
            await self.aclose()

    async def aclose(self):
        if not self.closed:
            self.closed = True
            try:
                self.lease.cancel()
                await asyncio.gather(self.lease, return_exceptions=True)
            finally:
                try:
                    await self.response.aclose()
                finally:
                    await self.finish(self.usage, self.error_summary)


class SlotTransport(httpx.AsyncBaseTransport):
    def __init__(
        self,
        upstream: httpx.AsyncClient,
        redis: Redis,
        key: str,
        slot: StoredSlot,
        record: Callable[[dict, int, int, str | None], Awaitable[None]],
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
        lease_ms = (seconds + 10) * 1000
        status = 500
        error_summary = None

        async def finish(usage, stream_error=None):
            try:
                await self.redis.zrem(self.key, token)
            finally:
                await self.record(
                    usage,
                    int((monotonic() - start) * 1000),
                    status,
                    stream_error or error_summary,
                )

        async def renew_lease():
            # Keep the slot even while the downstream consumer is between reads.
            interval = lease_ms / 3000
            while True:
                await asyncio.sleep(interval)
                try:
                    async with asyncio.timeout(interval):
                        renewed = await self.redis.execute_command(
                            "EVAL", _RENEW, 1, self.key, lease_ms, token
                        )
                except (RedisError, TimeoutError) as exc:
                    raise httpx.ReadError(
                        "Could not renew model stream concurrency lease",
                        request=request,
                    ) from exc
                if not renewed:
                    raise httpx.ReadError(
                        "Model stream concurrency lease expired", request=request
                    )

        while not await self.redis.execute_command(
            "EVAL",
            _ACQUIRE,
            1,
            self.key,
            self.slot.max_concurrency,
            lease_ms,
            token,
        ):
            if monotonic() - start >= min(seconds, 5):
                await self.record(
                    {}, int((monotonic() - start) * 1000), 429, "Model slot is busy"
                )
                return httpx.Response(
                    429, json={"error": {"message": "Model slot is busy"}}
                )
            await asyncio.sleep(0.05)

        usage = {}
        stream = None
        response = None
        try:
            async with asyncio.timeout(seconds):
                request.headers.update(inject_trace_headers())
                # Use the shared pool and URL mounts. The calling client owns
                # redirect handling and logs the HTTP request.
                transport = self.upstream._transport_for_url(request.url)
                try:
                    response = await transport.handle_async_request(request)
                except httpx.RequestError as exc:
                    exc.request = request
                    raise
                response.request = request
                status = response.status_code
                headers = response.headers.copy()
                headers.pop("content-encoding", None)
                headers.pop("content-length", None)
                if response.is_success and headers.get("content-type", "").startswith(
                    "text/event-stream"
                ):
                    stream = MeteredStream(response, finish, seconds, renew_lease)
                    return httpx.Response(
                        status,
                        headers=headers,
                        stream=stream,
                        extensions=response.extensions,
                    )
                body = await response.aread()
                if response.is_success:
                    try:
                        payload = response.json()
                    except (ValueError, RecursionError):
                        payload = None
                    if isinstance(payload, dict) and isinstance(
                        payload.get("usage"), dict
                    ):
                        usage = payload["usage"]
                else:
                    error_summary = (
                        upstream_error_summary(response.text, request)
                        or f"HTTP {status}"
                    )
                    # The SDK strips Authorization from the request on status errors.
                    response.extensions[ERROR_SUMMARY_EXTENSION] = error_summary
                return httpx.Response(
                    status,
                    headers=headers,
                    content=body,
                    extensions=response.extensions,
                )
        except TimeoutError as exc:
            error_summary = "Model response timeout"
            raise httpx.ReadTimeout(error_summary, request=request) from exc
        finally:
            if stream is None:
                try:
                    if response is not None:
                        await response.aclose()
                finally:
                    await finish(usage)


class SyncSlotTransport(httpx.BaseTransport):
    """Forward synchronous LangChain worker calls to the service's async I/O loop."""

    def __init__(self, transport: SlotTransport, loop: asyncio.AbstractEventLoop):
        self.transport = transport
        self.loop = loop

    def handle_request(self, request):
        async def send():
            response = await self.transport.handle_async_request(request)
            try:
                return httpx.Response(
                    response.status_code,
                    headers=response.headers,
                    content=await response.aread(),
                    extensions=response.extensions,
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
