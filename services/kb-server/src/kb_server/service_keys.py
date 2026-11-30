import secrets
from datetime import UTC, datetime
from ipaddress import ip_network
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response
from pydantic import AwareDatetime, Field, StringConstraints, field_validator
from shared_py.auth.accounts import audit
from shared_py.auth.admin import Paging
from shared_py.auth.dependencies import Session, require_sys_roles
from shared_py.auth.schemas import Page, Schema
from shared_py.auth.security import AuthError, token_hash
from shared_py.db.models import User
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from .models import ServiceApiKey

type ServiceKeyScope = Literal["kb:retrieve", "kb:qa", "kb:verify"]
Admin = Annotated[User, Depends(require_sys_roles("kb_admin"))]


class CreateServiceApiKeyRequest(Schema):
    name: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
    ]
    scopes: list[ServiceKeyScope] = Field(min_length=1)
    rate_limit_rpm: int = Field(default=120, ge=1, le=60000)
    allowed_ips: list[str] = Field(default_factory=list, max_length=64)
    expires_at: AwareDatetime | None = None

    @field_validator("scopes")
    @classmethod
    def distinct_scopes(cls, scopes: list[ServiceKeyScope]) -> list[ServiceKeyScope]:
        return list(dict.fromkeys(scopes))

    @field_validator("allowed_ips")
    @classmethod
    def normalize_networks(cls, networks: list[str]) -> list[str]:
        return [str(ip_network(item.strip(), strict=False)) for item in networks]

    @field_validator("expires_at")
    @classmethod
    def future_expiry(cls, value: datetime | None) -> datetime | None:
        if value is not None and value <= datetime.now(UTC):
            raise ValueError("Expiration must be in the future")
        return value


class ServiceApiKeyInfo(Schema):
    id: UUID
    name: str
    key_prefix: str
    scopes: list[ServiceKeyScope]
    rate_limit_rpm: int
    allowed_ips: list[str]
    expires_at: datetime | None
    revoked_at: datetime | None
    last_used_at: datetime | None
    created_by_id: UUID | None
    created_at: datetime
    updated_at: datetime


class ServiceApiKeyReceipt(Schema):
    key: ServiceApiKeyInfo
    api_key: str = Field(repr=False)


def generate_service_key() -> tuple[str, str, str]:
    prefix = f"kb_live_{secrets.token_hex(6)}"
    raw = f"{prefix}_{secrets.token_urlsafe(24)}"
    return prefix, raw, token_hash(raw)


async def locked_key(session: AsyncSession, key_id: UUID) -> ServiceApiKey:
    record = await session.get(ServiceApiKey, key_id, with_for_update=True)
    if record is None:
        raise AuthError(404, "SERVICE_KEY_NOT_FOUND", "Service API key not found")
    return record


def receipt(
    response: Response, record: ServiceApiKey, raw: str
) -> ServiceApiKeyReceipt:
    response.headers["Cache-Control"] = "no-store"
    return ServiceApiKeyReceipt(
        key=ServiceApiKeyInfo.model_validate(record), api_key=raw
    )


def service_key_router() -> APIRouter:
    router = APIRouter(prefix="/api/v1/admin/service-keys", tags=["admin"])

    @router.get(
        "", operation_id="listServiceApiKeys", response_model=Page[ServiceApiKeyInfo]
    )
    async def list_keys(
        session: Session, paging: Paging, actor: Admin, include_revoked: bool = True
    ):
        query = select(ServiceApiKey)
        if not include_revoked:
            query = query.where(ServiceApiKey.revoked_at.is_(None))
        return await paging.fetch(session, query, ServiceApiKey)

    @router.post(
        "",
        operation_id="createServiceApiKey",
        status_code=201,
        response_model=ServiceApiKeyReceipt,
    )
    async def create_key(
        data: CreateServiceApiKeyRequest,
        request: Request,
        response: Response,
        actor: Admin,
        session: Session,
    ):
        prefix, raw, digest = generate_service_key()
        record = await session.scalar(
            insert(ServiceApiKey)
            .values(
                **data.model_dump(),
                created_by_id=actor.id,
                key_prefix=prefix,
                key_hash=digest,
            )
            .on_conflict_do_nothing(index_elements=[ServiceApiKey.name])
            .returning(ServiceApiKey)
        )
        if record is None:
            raise AuthError(
                409, "SERVICE_KEY_NAME_EXISTS", "Service API key name already exists"
            )
        audit(
            session,
            request,
            actor.id,
            "admin.service_key.create",
            "service_api_key",
            record.id,
            name=record.name,
            key_prefix=record.key_prefix,
            scopes=record.scopes,
            rate_limit_rpm=record.rate_limit_rpm,
        )
        return receipt(response, record, raw)

    @router.post(
        "/{key_id}/rotate",
        operation_id="rotateServiceApiKey",
        response_model=ServiceApiKeyReceipt,
    )
    async def rotate_key(
        key_id: UUID,
        request: Request,
        response: Response,
        actor: Admin,
        session: Session,
    ):
        record = await locked_key(session, key_id)
        if record.revoked_at is not None:
            raise AuthError(409, "SERVICE_KEY_REVOKED", "Service API key is revoked")
        old_prefix = record.key_prefix
        record.key_prefix, raw, record.key_hash = generate_service_key()
        await session.flush()
        await session.refresh(record)
        audit(
            session,
            request,
            actor.id,
            "admin.service_key.rotate",
            "service_api_key",
            key_id,
            old_prefix=old_prefix,
            new_prefix=record.key_prefix,
        )
        return receipt(response, record, raw)

    @router.delete("/{key_id}", operation_id="revokeServiceApiKey", status_code=204)
    async def revoke_key(
        key_id: UUID, request: Request, actor: Admin, session: Session
    ):
        record = await locked_key(session, key_id)
        if record.revoked_at is None:
            record.revoked_at = datetime.now(UTC)
            audit(
                session,
                request,
                actor.id,
                "admin.service_key.revoke",
                "service_api_key",
                key_id,
            )

    return router
