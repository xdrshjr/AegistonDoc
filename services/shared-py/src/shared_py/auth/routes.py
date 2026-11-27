import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi import APIRouter, Cookie, Request, Response
from sqlalchemy import select, update
from starlette.concurrency import run_in_threadpool

from shared_py.db.models import InviteCode, RefreshToken, User
from shared_py.db.session import rls_session_scope

from .accounts import audit, create_account, locked_user, revoke_sessions
from .dependencies import Actor, Session
from .schemas import (
    ChangePasswordRequest,
    CollabMe,
    LoginRequest,
    RegisterRequest,
    TokenResponse,
    UserInfo,
)
from .security import (
    COOKIE_PATH,
    AuthError,
    access_token,
    password_hasher,
    token_hash,
    validate_password,
)


async def issue(
    request: Request,
    response: Response,
    session: Session,
    user: User,
    previous: RefreshToken | None = None,
):
    settings = request.app.state.settings
    lifetime = timedelta(days=settings.jwt_refresh_token_expire_days)
    raw = secrets.token_urlsafe(48)
    record = RefreshToken(
        id=uuid4(),
        user_id=user.id,
        token_hash=token_hash(raw),
        family_id=previous.family_id if previous else uuid4(),
        expires_at=datetime.now(UTC) + lifetime,
    )
    session.add(record)
    await session.flush()
    if previous:
        previous.consumed_at = datetime.now(UTC)
        previous.replaced_by_id = record.id
    response.set_cookie(
        "refresh_token",
        raw,
        path=COOKIE_PATH,
        httponly=True,
        samesite="lax",
        secure=settings.app_env == "prod",
        max_age=int(lifetime.total_seconds()),
    )
    response.headers["Cache-Control"] = "no-store"
    return {
        "access_token": access_token(settings, user),
        "token_type": "bearer",
        "expires_in": settings.jwt_access_token_expire_minutes * 60,
        "must_change_password": user.must_change_password,
        "user": user,
    }


def auth_router(role_type, collab: bool):
    router = APIRouter(prefix=COOKIE_PATH, tags=["auth"])
    tokens = TokenResponse[role_type]

    @router.post("/login", operation_id="login", response_model=tokens)
    async def login(
        data: LoginRequest, request: Request, response: Response, session: Session
    ):
        cache = request.app.state.redis
        ip = request.client.host if request.client else ""
        key = f"login_fail:{data.username.lower()}:{ip}"
        if int(await cache.get(key) or 0) >= 5:
            raise AuthError(
                429, "LOGIN_RATE_LIMITED", "Try again after the login cooldown"
            )
        user = await session.scalar(
            select(User).where(User.username == data.username).with_for_update()
        )
        if (
            not user
            or user.status != "active"
            or not await run_in_threadpool(
                password_hasher.verify, data.password, user.password_hash
            )
        ):
            count = await cache.eval(
                "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],900) end; return n",
                1,
                key,
            )
            if count >= 5:
                raise AuthError(
                    429, "LOGIN_RATE_LIMITED", "Try again after the login cooldown"
                )
            raise AuthError(401, "INVALID_CREDENTIALS", "Invalid credentials")
        # The row lock serializes fresh logins with admin revocation. Old JWTs
        # remain invalid by token_version after this fresh credential check.
        await cache.delete(key, f"revoked_uid:{user.id}")
        user.last_login_at = datetime.now(UTC)
        audit(session, request, user.id, "auth.login", "user", user.id)
        return await issue(request, response, session, user)

    @router.post(
        "/register-by-invite", operation_id="registerByInvite", response_model=tokens
    )
    async def register(
        data: RegisterRequest, request: Request, response: Response, session: Session
    ):
        invite = await session.scalar(
            select(InviteCode)
            .where(InviteCode.code == data.invite_code)
            .with_for_update()
        )
        if (
            not invite
            or invite.revoked_at
            or (invite.expires_at and invite.expires_at <= datetime.now(UTC))
            or invite.used_count >= invite.max_uses
        ):
            raise AuthError(403, "INVALID_INVITE", "Invitation unavailable")
        user = await create_account(
            request.app,
            session,
            data.username,
            data.display_name,
            data.department,
            invite.preset_role,
            data.password,
            False,
            invite,
        )
        invite.used_count += 1
        audit(session, request, user.id, "auth.register", "invite_code", invite.id)
        return await issue(request, response, session, user)

    @router.post("/refresh", operation_id="refresh", response_model=tokens)
    async def refresh(
        request: Request,
        response: Response,
        session: Session,
        refresh_token: str | None = Cookie(None),
    ):
        digest = token_hash(refresh_token or "")
        uid = await session.scalar(
            select(RefreshToken.user_id).where(RefreshToken.token_hash == digest)
        )
        invalid = AuthError(
            401, "INVALID_REFRESH_TOKEN", "Refresh token unavailable", clear_cookie=True
        )
        if uid is None:
            raise invalid
        # Always lock the user before the token, including for family revocation.
        user = await locked_user(session, uid)
        record = await session.scalar(
            select(RefreshToken)
            .where(RefreshToken.token_hash == digest)
            .with_for_update()
        )
        if record is None:
            raise invalid
        if record.consumed_at:
            await session.execute(
                update(RefreshToken)
                .where(
                    RefreshToken.family_id == record.family_id,
                    RefreshToken.revoked_at.is_(None),
                )
                .values(revoked_at=datetime.now(UTC))
            )
            await session.commit()
            raise AuthError(
                401,
                "REFRESH_TOKEN_REUSED",
                "Refresh token family revoked",
                clear_cookie=True,
            )
        if (
            record.revoked_at
            or record.expires_at <= datetime.now(UTC)
            or user.status != "active"
            or await request.app.state.redis.exists(f"revoked_uid:{uid}")
        ):
            raise invalid
        request.state.user_id = str(uid)
        return await issue(request, response, session, user, record)

    @router.post("/logout", operation_id="logout", status_code=204)
    async def logout(
        request: Request,
        response: Response,
        session: Session,
        actor: Actor,
        refresh_token: str | None = Cookie(None),
    ):
        await session.execute(
            update(RefreshToken)
            .where(
                RefreshToken.user_id == actor.id,
                RefreshToken.token_hash == token_hash(refresh_token or ""),
            )
            .values(revoked_at=datetime.now(UTC))
        )
        response.delete_cookie(
            "refresh_token",
            path=COOKIE_PATH,
            httponly=True,
            secure=request.app.state.settings.app_env == "prod",
        )

    @router.post(
        "/change-password", operation_id="changePassword", response_model=tokens
    )
    async def change_password(
        data: ChangePasswordRequest,
        request: Request,
        response: Response,
        session: Session,
        actor: Actor,
    ):
        user = await locked_user(session, actor.id)
        if user.status != "active" or not await run_in_threadpool(
            password_hasher.verify, data.old_password, user.password_hash
        ):
            raise AuthError(401, "INVALID_CREDENTIALS", "Invalid credentials")
        try:
            validate_password(data.new_password, user.username)
        except ValueError as exc:
            raise AuthError(422, "INVALID_PASSWORD", str(exc)) from None
        user.password_hash = await run_in_threadpool(
            password_hasher.hash, data.new_password
        )
        user.must_change_password = False
        await revoke_sessions(session, user)
        audit(session, request, user.id, "auth.change_password", "user", user.id)
        return await issue(request, response, session, user)

    @router.get(
        "/me",
        operation_id="getAuthMe",
        response_model=CollabMe if collab else UserInfo[role_type],
    )
    async def me(request: Request, actor: Actor):
        if not collab:
            return actor
        async with rls_session_scope(
            request.app.state.db.session_factory, actor.id
        ) as session:
            spaces = await request.app.state.spaces.list_visible(session, actor.id)
        return dict(**UserInfo.model_validate(actor).model_dump(), workspaces=spaces)

    return router
