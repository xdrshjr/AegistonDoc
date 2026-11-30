import hmac
import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from ipaddress import IPv6Address, ip_address, ip_network
from typing import Annotated
from unicodedata import category
from uuid import UUID

from fastapi import Header, Request
from redis.asyncio import Redis
from shared_py.auth.security import AuthError, token_hash
from shared_py.db.models import AuditLog
from sqlalchemy import select
from structlog.contextvars import get_contextvars

from .models import ServiceApiKey
from .service_keys import ServiceKeyScope


@dataclass(frozen=True)
class ServiceKeyPrincipal:
    key_id: UUID
    name: str
    key_prefix: str
    scopes: tuple[str, ...]
    rate_limit_rpm: int
    caller_trace: str | None
    client_ip: str | None


@dataclass(frozen=True)
class TokenBucketResult:
    allowed: bool
    retry_after_ms: int


# One token is 60,000 units. Each millisecond restores exactly rpm units.
_TOKEN_BUCKET = """
local rpm = tonumber(ARGV[1])
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local state = redis.call('HMGET', KEYS[1], 'balance', 'updated_ms')
local capacity = rpm * 60000
local balance = capacity
if state[1] then
    local previous = tonumber(state[2])
    now = math.max(now, previous)
    balance = math.min(capacity, tonumber(state[1]) + (now - previous) * rpm)
end
local allowed, retry = 0, 0
if balance >= 60000 then
    balance = balance - 60000
    allowed = 1
else
    retry = math.ceil((60000 - balance) / rpm)
end
redis.call('HSET', KEYS[1], 'balance', balance, 'updated_ms', now)
redis.call('EXPIRE', KEYS[1], 120)
return {allowed, retry}
"""


async def consume_token_bucket(
    redis: Redis, bucket_key: str, rate_limit_rpm: int
) -> TokenBucketResult:
    allowed, retry = await redis.eval(_TOKEN_BUCKET, 1, bucket_key, rate_limit_rpm)
    return TokenBucketResult(bool(allowed), retry)


def is_ip_allowed(client_ip: str | None, allowed_ips: Sequence[str]) -> bool:
    if not allowed_ips:
        return True
    try:
        address = ip_address(client_ip or "")
    except ValueError:
        return False
    candidates = [address]
    if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
        candidates.append(address.ipv4_mapped)
    return any(
        candidate in ip_network(network, strict=False)
        for network in allowed_ips
        for candidate in candidates
    )


def require_service_api_key(
    *required_scopes: ServiceKeyScope, audit_action: str | None = None
):
    async def authenticate(
        request: Request,
        raw: Annotated[str | None, Header(alias="X-KB-API-Key")] = None,
        caller_trace: Annotated[str | None, Header(alias="X-Caller-Trace")] = None,
    ) -> ServiceKeyPrincipal:
        if not raw or not raw.startswith("kb_live_"):
            raise AuthError(401, "INVALID_API_KEY", "Invalid service API key")
        if caller_trace is not None:
            if any(category(char) == "Cc" for char in caller_trace):
                raise AuthError(
                    400,
                    "INVALID_CALLER_TRACE",
                    "Caller trace contains control characters",
                )
            caller_trace = caller_trace.strip()[:128] or None
        digest = token_hash(raw)
        client_ip = request.client.host if request.client else None
        # Release the key lock and persist the audit before running the business handler.
        async with request.app.state.db.session_factory.begin() as session:
            record = await session.scalar(
                select(ServiceApiKey)
                .where(ServiceApiKey.key_hash == digest)
                .with_for_update()
            )
            if record is None or not hmac.compare_digest(record.key_hash, digest):
                raise AuthError(401, "INVALID_API_KEY", "Invalid service API key")
            now = datetime.now(UTC)
            if record.revoked_at is not None:
                raise AuthError(401, "API_KEY_REVOKED", "Service API key is revoked")
            if record.expires_at is not None and record.expires_at <= now:
                raise AuthError(401, "API_KEY_EXPIRED", "Service API key has expired")
            if not is_ip_allowed(client_ip, record.allowed_ips):
                raise AuthError(403, "IP_NOT_ALLOWED", "Client IP is not allowed")
            if not set(required_scopes).issubset(record.scopes):
                raise AuthError(
                    403, "INSUFFICIENT_SCOPE", "Service API key lacks required scope"
                )
            result = await consume_token_bucket(
                request.app.state.redis,
                f"kb:ratelimit:service_key:{record.id}",
                record.rate_limit_rpm,
            )
            if not result.allowed:
                raise AuthError(
                    429,
                    "RATE_LIMIT_EXCEEDED",
                    "Service API key rate limit exceeded",
                    headers={
                        "Retry-After": str(
                            max(1, math.ceil(result.retry_after_ms / 1000))
                        ),
                        "X-RateLimit-Limit": str(record.rate_limit_rpm),
                        "X-RateLimit-Remaining": "0",
                    },
                )
            record.last_used_at = now
            session.add(
                AuditLog(
                    actor_type="service_key",
                    actor_user_id=None,
                    action=audit_action or f"open_api.{request.scope['route'].name}",
                    resource_type="service_api_key",
                    resource_id=str(record.id),
                    trace_id=get_contextvars().get("trace_id"),
                    ip_address=client_ip,
                    details={
                        "key_prefix": record.key_prefix,
                        "key_name": record.name,
                        "caller_trace": caller_trace,
                        "path": request.url.path,
                        "scopes": list(required_scopes),
                    },
                )
            )
            return ServiceKeyPrincipal(
                record.id,
                record.name,
                record.key_prefix,
                tuple(record.scopes),
                record.rate_limit_rpm,
                caller_trace,
                client_ip,
            )

    return authenticate
