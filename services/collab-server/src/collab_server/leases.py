from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import Field
from redis.asyncio import Redis
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError

type HolderType = Literal["user", "agent"]
type LeaseTTL = Annotated[int, Field(ge=15, le=600)]


class DocumentLease(Schema):
    holder_user_id: UUID
    holder_username: str
    holder_type: HolderType
    acquired_at: datetime
    expires_at: datetime


class GrantedDocumentLease(DocumentLease):
    lease_token: UUID


class DocumentLeaseStatus(Schema):
    lease: DocumentLease | None


class AcquireDocumentLease(Schema):
    lease_token: UUID | None = None
    ttl_seconds: LeaseTTL | None = None


# Redis serializes the check and mutation. Its clock also determines expiry.
_LEASE_SCRIPT = """
local action, user_id, holder_type, token = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local raw = redis.call('GET', KEYS[1])
local lease = raw and cjson.decode(raw)
local matches = lease and lease.holder_user_id == user_id
    and lease.holder_type == holder_type and lease.lease_token == token

if action == 'assert' then
    if matches or (not lease and ARGV[5] == '1') then return {'ok'} end
elseif action == 'release' then
    if not lease or matches or ARGV[5] == '1' then
        if lease then redis.call('DEL', KEYS[1]) end
        return {'ok'}
    end
elseif action == 'acquire' and (matches or (not lease and token == '')) then
    local ttl = tonumber(ARGV[5])
    local time = redis.call('TIME')
    local now = tonumber(time[1]) + tonumber(time[2]) / 1000000
    lease = lease or {
        holder_user_id = user_id, holder_type = holder_type,
        holder_username = ARGV[6], lease_token = ARGV[7], acquired_at = now
    }
    lease.expires_at = now + ttl
    raw = cjson.encode(lease)
    redis.call('SET', KEYS[1], raw, 'EX', ttl)
    return {'ok', raw}
end
return {'conflict', raw or ''}
"""


def _key(workspace_id: UUID, doc_id: UUID) -> str:
    return f"collab:doc_lease:{workspace_id}:{doc_id}"


def _workspace(actor: PrincipalContext) -> UUID:
    if actor.workspace_id is None:
        raise AuthError(403, "FORBIDDEN", "A workspace principal is required")
    return actor.workspace_id


def require_document_editor(actor: PrincipalContext) -> None:
    if actor.ws_role not in {"ws_owner", "ws_editor"}:
        raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")


def _public(lease: GrantedDocumentLease) -> DocumentLease:
    return DocumentLease.model_validate(lease.model_dump(exclude={"lease_token"}))


async def _evaluate(
    redis: Redis,
    actor: PrincipalContext,
    doc_id: UUID,
    action: str,
    holder_type: HolderType,
    token: UUID | None,
    *args: str | int,
) -> list[bytes | str]:
    result = await redis.eval(
        _LEASE_SCRIPT,
        1,
        _key(_workspace(actor), doc_id),
        action,
        str(actor.user_id),
        holder_type,
        str(token) if token else "",
        *args,
    )
    if result[0] in (b"ok", "ok"):
        return result
    if result[1]:
        lease = GrantedDocumentLease.model_validate_json(result[1])
        raise AuthError(
            409,
            "DOCUMENT_LEASE_CONFLICT",
            f"Document lease is held by {lease.holder_username} ({lease.holder_type}, "
            f"{lease.holder_user_id}) until {lease.expires_at.isoformat()}",
        )
    raise AuthError(
        409, "DOCUMENT_LEASE_REQUIRED", "An active document lease is required"
    )


async def get_document_lease(
    redis: Redis, workspace_id: UUID, doc_id: UUID
) -> DocumentLease | None:
    raw = await redis.get(_key(workspace_id, doc_id))
    return _public(GrantedDocumentLease.model_validate_json(raw)) if raw else None


async def acquire_document_lease(
    redis: Redis,
    actor: PrincipalContext,
    doc_id: UUID,
    *,
    ttl_seconds: int,
    lease_token: UUID | None = None,
    holder_type: HolderType = "user",
) -> GrantedDocumentLease:
    require_document_editor(actor)
    if not 15 <= ttl_seconds <= 600:
        raise ValueError("Document lease TTL must be between 15 and 600 seconds")
    result = await _evaluate(
        redis,
        actor,
        doc_id,
        "acquire",
        holder_type,
        lease_token,
        ttl_seconds,
        actor.username,
        str(uuid4()),
    )
    return GrantedDocumentLease.model_validate_json(result[1])


async def acquire_agent_lease(
    redis: Redis,
    actor: PrincipalContext,
    doc_id: UUID,
    *,
    ttl_seconds: int = 120,
    lease_token: UUID | None = None,
) -> GrantedDocumentLease:
    return await acquire_document_lease(
        redis,
        actor,
        doc_id,
        ttl_seconds=ttl_seconds,
        lease_token=lease_token,
        holder_type="agent",
    )


async def assert_document_lease(
    redis: Redis,
    actor: PrincipalContext,
    doc_id: UUID,
    lease_token: UUID | None,
    *,
    holder_type: HolderType = "user",
    allow_unleased: bool = False,
) -> None:
    require_document_editor(actor)
    await _evaluate(
        redis,
        actor,
        doc_id,
        "assert",
        holder_type,
        lease_token,
        "1" if allow_unleased and lease_token is None else "0",
    )


async def release_document_lease(
    redis: Redis,
    actor: PrincipalContext,
    doc_id: UUID,
    lease_token: UUID | None,
    *,
    force: bool = False,
    holder_type: HolderType = "user",
) -> None:
    require_document_editor(actor)
    if force and actor.ws_role != "ws_owner":
        raise AuthError(403, "FORBIDDEN", "Only a workspace owner can force release")
    await _evaluate(
        redis, actor, doc_id, "release", holder_type, lease_token, "1" if force else "0"
    )


async def clear_document_lease(redis: Redis, workspace_id: UUID, doc_id: UUID) -> None:
    await redis.delete(_key(workspace_id, doc_id))
