from datetime import UTC, datetime
from uuid import UUID

from fastapi import Request
from sqlalchemy import select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from structlog.contextvars import get_contextvars

from shared_py.db.models import AuditLog, InviteCode, RefreshToken, User

from .security import AuthError, password_hasher, validate_password


def audit_entry(
    request: Request,
    actor: UUID,
    action: str,
    resource: str,
    target: UUID | None = None,
    workspace: UUID | None = None,
    **details,
) -> AuditLog:
    request.state.user_id = str(actor)
    return AuditLog(
        actor_user_id=actor,
        actor_type="user",
        action=action,
        resource_type=resource,
        resource_id=str(target) if target else None,
        workspace_id=workspace,
        trace_id=get_contextvars().get("trace_id"),
        ip_address=request.client.host if request.client else None,
        details=details,
    )


def audit(
    session: AsyncSession,
    request: Request,
    actor: UUID,
    action: str,
    resource: str,
    target: UUID | None = None,
    workspace: UUID | None = None,
    **details,
) -> None:
    session.add(
        audit_entry(request, actor, action, resource, target, workspace, **details)
    )


async def create_account(
    app: Starlette,
    session: AsyncSession,
    username: str,
    display_name: str,
    department: str,
    sys_role: str,
    password: str,
    must_change: bool,
    invite: InviteCode | None = None,
) -> User:
    hashed = await run_in_threadpool(password_hasher.hash, password)
    user = await session.scalar(
        insert(User)
        .values(
            username=username,
            display_name=display_name,
            department=department,
            sys_role=sys_role,
            password_hash=hashed,
            must_change_password=must_change,
        )
        .on_conflict_do_nothing(index_elements=[User.username])
        .returning(User)
    )
    if user is None:
        raise AuthError(409, "USERNAME_EXISTS", "Username already exists")
    if app.state.spaces:
        await app.state.spaces.provision(session, user, invite)
    return user


async def bootstrap_admin(app: Starlette):
    settings = app.state.settings
    username, password = (
        settings.bootstrap_admin_username,
        settings.bootstrap_admin_password,
    )
    if not username and not password:
        return
    if not username or not password:
        raise ValueError("Configure both bootstrap credentials")
    validate_password(password, username)
    async with app.state.db.session_factory.begin() as session:
        await session.execute(
            text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
            {"key": "bootstrap:" + username},
        )
        if not await session.scalar(select(User.id).where(User.username == username)):
            await create_account(
                app,
                session,
                username,
                username,
                "",
                app.state.admin_role,
                password,
                True,
            )


async def revoke_sessions(session: AsyncSession, user: User):
    user.token_version += 1
    await session.execute(
        update(RefreshToken)
        .where(RefreshToken.user_id == user.id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=datetime.now(UTC))
    )


async def force_revoke(request: Request, session: AsyncSession, user: User):
    await revoke_sessions(session, user)
    await request.app.state.redis.set(
        f"revoked_uid:{user.id}",
        "1",
        ex=request.app.state.settings.jwt_access_token_expire_minutes * 60,
    )


async def locked_user(session: AsyncSession, uid: UUID) -> User:
    user = await session.get(User, uid, with_for_update=True, populate_existing=True)
    if not user:
        raise AuthError(404, "USER_NOT_FOUND", "User not found")
    return user
