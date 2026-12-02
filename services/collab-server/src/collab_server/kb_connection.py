"""System-wide KB connection configuration and administrative API."""

from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Annotated, Any, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import AfterValidator, Field, SecretStr, ValidationError
from redis.exceptions import RedisError
from shared_py.ai_hub import ModelHub
from shared_py.auth.dependencies import PrincipalContext, Session, require_sys_roles
from shared_py.auth.schemas import Schema
from shared_py.auth.security import AuthError
from shared_py.config import CollabSettings
from shared_py.db.models import AuditLog, User
from shared_py.observability.tracing import get_current_trace_id
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .models import KBConnection

if TYPE_CHECKING:
    from .kb_client import KBClient

DEFAULT_KEY = "default"
DEFAULT_TIMEOUT = 20
CACHE_TTL_SECONDS = 15
PROBE_HISTORY_LIMIT = 10
ConnectionSource = Literal["database", "env", "unconfigured"]


def validate_base_url(value: str) -> str:
    value = value.strip()
    try:
        if any(char.isspace() or ord(char) < 32 for char in value) or any(
            char in value for char in "\\?#"
        ):
            raise ValueError
        parts = urlsplit(value)
        url = httpx.URL(value)
        if (
            parts.scheme not in {"http", "https"}
            or not url.host
            or "@" in parts.netloc
            or parts.port == 0
        ):
            raise ValueError
    except (ValueError, httpx.InvalidURL):
        raise ValueError(
            "Enter an HTTP or HTTPS base URL without credentials, query or fragment"
        ) from None
    return value.rstrip("/")


def validate_api_key(value: SecretStr) -> SecretStr:
    raw = value.get_secret_value()
    if (
        not raw.startswith("kb_live_")
        or not 8 < len(raw) <= 512
        or not raw.isascii()
        or not all(char.isalnum() or char in "_-" for char in raw)
    ):
        raise ValueError("Enter a kb_live_ service key")
    return value


BaseURL = Annotated[str, Field(max_length=2048), AfterValidator(validate_base_url)]
ServiceKey = Annotated[SecretStr, AfterValidator(validate_api_key)]


class KBConnectionOverrides(Schema):
    base_url: BaseURL | None = None
    api_key: ServiceKey | None = None


class KBConnectionWrite(Schema):
    base_url: BaseURL
    api_key: ServiceKey | None = None
    enabled: bool = True
    timeout_seconds: int = Field(default=DEFAULT_TIMEOUT, ge=1, le=120)


class KBProbeResult(Schema):
    ok: bool
    detail: str
    latency_ms: int
    status_code: int | None
    channel_status: dict[str, str]
    caller_trace: str
    trace_id: str


class KBProbeRecord(KBProbeResult):
    id: UUID
    tested_at: datetime
    temporary: bool


class KBConnectionView(Schema):
    source: ConnectionSource
    base_url: str | None
    has_api_key: bool
    key_prefix: str | None
    enabled: bool
    timeout_seconds: int
    last_tested_at: datetime | None
    last_test_ok: bool | None
    last_test_detail: str | None
    last_test_latency_ms: int | None
    probe_history: list[KBProbeRecord]


class StoredConnection(Schema):
    base_url: str
    api_key_encrypted: str | None = Field(repr=False)
    key_prefix: str | None
    enabled: bool
    timeout_seconds: int
    updated_at: datetime


@dataclass(frozen=True)
class EffectiveConnection:
    source: ConnectionSource
    base_url: str | None
    key_prefix: str | None
    api_key: SecretStr | None = field(repr=False)
    enabled: bool = True
    timeout_seconds: int = DEFAULT_TIMEOUT
    updated_at: datetime | None = None
    key_unreadable: bool = False

    @property
    def unavailable_reason(self) -> str | None:
        if not self.enabled:
            return "KB connection is disabled"
        if self.key_unreadable:
            return "KB service key could not be decrypted"
        if not self.base_url or not self.api_key:
            return "KB connection is not configured"
        return None


def key_prefix(raw: str) -> str:
    # Issued keys contain a 12-character identifier after kb_live_.
    if raw.startswith("kb_live_"):
        return raw[:20] if len(raw) > 20 else "kb_live_"
    return "••••"


class KBConnectionStore:
    def __init__(self, settings: CollabSettings, hub: ModelHub):
        self.settings = settings
        self.hub = hub
        self.sessions = hub.sessions
        self.redis = hub.redis
        self.cache_key = f"{settings.service_name}:kb_connection:{DEFAULT_KEY}"

    @staticmethod
    async def lock(session: AsyncSession) -> None:
        # Also serialize cache fills on an empty slot. Invalidate under this same
        # lock before commit so no reader can repopulate a superseded config.
        await session.execute(
            text(
                "SELECT pg_advisory_xact_lock(hashtext('collab:kb_connection:default'))"
            )
        )

    async def invalidate(self) -> None:
        try:
            await self.redis.delete(self.cache_key)
        except RedisError:
            raise AuthError(
                503, "KB_CACHE_UNAVAILABLE", "KB configuration cache is unavailable"
            ) from None

    def effective(self, stored: StoredConnection | None) -> EffectiveConnection:
        if stored is None:
            raw = self.settings.kb_service_api_key
            try:
                url = validate_base_url(self.settings.kb_open_api_base_url)
            except ValueError:
                url = None
            return EffectiveConnection(
                source="env" if url and raw else "unconfigured",
                base_url=url,
                key_prefix=key_prefix(raw) if raw else None,
                api_key=SecretStr(raw) if raw else None,
            )
        secret = None
        if stored.api_key_encrypted:
            try:
                secret = SecretStr(
                    self.hub.cipher.decrypt(stored.api_key_encrypted.encode()).decode()
                )
            except (InvalidToken, UnicodeError):
                pass
        return EffectiveConnection(
            source="database",
            base_url=stored.base_url,
            key_prefix=stored.key_prefix,
            api_key=secret,
            enabled=stored.enabled,
            timeout_seconds=stored.timeout_seconds,
            updated_at=stored.updated_at,
            key_unreadable=bool(stored.api_key_encrypted and secret is None),
        )

    async def resolve(self) -> EffectiveConnection:
        try:
            if cached := await self.redis.get(self.cache_key):
                return self.effective(
                    None
                    if cached in ("null", b"null")
                    else StoredConnection.model_validate_json(cached)
                )
        except (RedisError, ValidationError):
            pass
        async with self.sessions.begin() as session:
            await self.lock(session)
            row = await session.get(KBConnection, DEFAULT_KEY)
            stored = StoredConnection.model_validate(row) if row is not None else None
            try:
                await self.redis.set(
                    self.cache_key,
                    stored.model_dump_json() if stored else "null",
                    ex=CACHE_TTL_SECONDS,
                )
            except RedisError:
                pass
        return self.effective(stored)

    async def view(
        self, session: AsyncSession, row: KBConnection | None
    ) -> KBConnectionView:
        stored = StoredConnection.model_validate(row) if row is not None else None
        effective = self.effective(stored)
        probes = (
            select(AuditLog)
            .where(
                AuditLog.action == "kb.connection.test",
                AuditLog.resource_id == DEFAULT_KEY,
            )
            .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        )
        records = (await session.scalars(probes.limit(PROBE_HISTORY_LIMIT))).all()
        latest = None
        if row is None:
            latest = await session.scalar(
                probes.where(
                    AuditLog.details["temporary"].as_boolean().is_(False),
                    AuditLog.details["source"].as_string() == effective.source,
                    AuditLog.details["base_url"]
                    .as_string()
                    .is_not_distinct_from(effective.base_url),
                    AuditLog.details["key_prefix"]
                    .as_string()
                    .is_not_distinct_from(effective.key_prefix),
                ).limit(1)
            )
        details = latest.details if latest else {}
        return KBConnectionView(
            source=effective.source,
            base_url=effective.base_url,
            has_api_key=bool(effective.api_key or effective.key_unreadable),
            key_prefix=effective.key_prefix,
            enabled=effective.enabled,
            timeout_seconds=effective.timeout_seconds,
            last_tested_at=(
                row.last_tested_at if row else (latest.created_at if latest else None)
            ),
            last_test_ok=row.last_test_ok if row else details.get("ok"),
            last_test_detail=row.last_test_detail if row else details.get("detail"),
            last_test_latency_ms=(
                row.last_test_latency_ms if row else details.get("latency_ms")
            ),
            probe_history=[
                KBProbeRecord(
                    id=log.id,
                    tested_at=log.created_at,
                    temporary=log.details["temporary"],
                    ok=log.details["ok"],
                    detail=log.details["detail"],
                    latency_ms=log.details["latency_ms"],
                    status_code=log.details["status_code"],
                    channel_status=log.details["channel_status"],
                    caller_trace=log.details["caller_trace"],
                    trace_id=log.details["trace_id"],
                )
                for log in records
            ],
        )


def connection_audit(
    actor: PrincipalContext | None,
    action: str,
    trace_id: str | None,
    /,
    **details: object,
) -> AuditLog:
    return AuditLog(
        actor_type="user" if actor else "service",
        actor_user_id=actor.user_id if actor else None,
        workspace_id=actor.workspace_id if actor else None,
        action=action,
        resource_type="kb_connection",
        resource_id=DEFAULT_KEY,
        trace_id=trace_id,
        details=details,
    )


def admin_principal(actor: User) -> PrincipalContext:
    return PrincipalContext(actor.id, actor.username, actor.sys_role)


class RedactedValidationRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def handle(request: Request) -> Response:
            try:
                return await handler(request)
            except RequestValidationError as exc:
                # Validation may fail before SecretStr wraps the incoming value.
                return JSONResponse(
                    status_code=422,
                    content={
                        "detail": [
                            {key: error[key] for key in ("loc", "type", "msg")}
                            for error in exc.errors()
                        ]
                    },
                )

        return handle


router = APIRouter(
    prefix="/api/v1/admin/kb-connection",
    tags=["kb-connection"],
    route_class=RedactedValidationRoute,
)
Reader = Annotated[User, Depends(require_sys_roles("sys_admin", "auditor"))]
Admin = Annotated[User, Depends(require_sys_roles("sys_admin"))]


@router.get("", operation_id="getKbConnection")
async def get_connection(
    request: Request, session: Session, actor: Reader
) -> KBConnectionView:
    store: KBConnectionStore = request.app.state.kb_connections
    return await store.view(session, await session.get(KBConnection, DEFAULT_KEY))


@router.put("", operation_id="saveKbConnection")
async def save_connection(
    data: KBConnectionWrite, request: Request, session: Session, actor: Admin
) -> KBConnectionView:
    store: KBConnectionStore = request.app.state.kb_connections
    await store.lock(session)
    row = await session.get(KBConnection, DEFAULT_KEY)
    if row is None:
        row = KBConnection(connection_key=DEFAULT_KEY)
        session.add(row)
    row.base_url = data.base_url
    row.enabled = data.enabled
    row.timeout_seconds = data.timeout_seconds
    if data.api_key is not None:
        row.api_key_encrypted = store.hub.encrypt(data.api_key)
        row.key_prefix = key_prefix(data.api_key.get_secret_value())
    row.last_tested_at = None
    row.last_test_ok = None
    row.last_test_detail = None
    row.last_test_latency_ms = None
    row.updated_by_id = actor.id
    row.updated_at = datetime.now(UTC)
    session.add(
        connection_audit(
            admin_principal(actor), "kb.connection.save", get_current_trace_id()
        )
    )
    await store.invalidate()
    await session.flush()
    return await store.view(session, row)


@router.delete("", operation_id="deleteKbConnection", status_code=204)
async def delete_connection(
    request: Request, session: Session, actor: Admin
) -> Response:
    store: KBConnectionStore = request.app.state.kb_connections
    await store.lock(session)
    if row := await session.get(KBConnection, DEFAULT_KEY):
        await session.delete(row)
    session.add(
        connection_audit(
            admin_principal(actor), "kb.connection.delete", get_current_trace_id()
        )
    )
    await store.invalidate()
    return Response(status_code=204)


@router.post("/test", operation_id="testKbConnection")
async def test_connection(
    request: Request,
    session: Session,
    actor: Admin,
    data: KBConnectionOverrides | None = None,
) -> KBProbeResult:
    store: KBConnectionStore = request.app.state.kb_connections
    client: KBClient = request.app.state.kb_client
    principal = admin_principal(actor)
    row = await session.get(KBConnection, DEFAULT_KEY)
    connection = store.effective(
        StoredConnection.model_validate(row) if row is not None else None
    )
    await session.commit()

    temporary = bool(data and (data.base_url is not None or data.api_key is not None))
    target = connection
    if temporary and data is not None:
        target = replace(
            connection,
            base_url=data.base_url or connection.base_url,
            api_key=data.api_key or connection.api_key,
            key_unreadable=connection.key_unreadable and data.api_key is None,
            enabled=True,
        )
    result = await client.probe(
        target,
        request_id=request.headers.get("X-Request-ID") or str(uuid4()),
    )
    tested_at = datetime.now(UTC)
    async with store.sessions.begin() as audit_session:
        if not temporary and connection.source == "database":
            await store.lock(audit_session)
            current = await audit_session.get(KBConnection, DEFAULT_KEY)
            if (
                current is not None
                and current.updated_at == connection.updated_at
                and (
                    current.last_tested_at is None or current.last_tested_at < tested_at
                )
            ):
                current.last_tested_at = tested_at
                current.last_test_ok = result.ok
                current.last_test_detail = result.detail
                current.last_test_latency_ms = result.latency_ms
        audit = connection_audit(
            principal,
            "kb.connection.test",
            result.trace_id,
            **result.model_dump(),
            temporary=temporary,
            source=connection.source,
            base_url=connection.base_url,
            key_prefix=connection.key_prefix,
            endpoint="/open/v1/kb/retrieve",
            status=result.status_code,
            degraded=not result.ok,
        )
        audit.created_at = tested_at
        audit_session.add(audit)
    return result
