from dataclasses import dataclass
from typing import Annotated
from uuid import UUID

from fastapi import Depends, Header, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from shared_py.db.models import User
from shared_py.db.session import bind_rls_user, get_db_session

from .security import AuthError, decode_access

Session = Annotated[AsyncSession, Depends(get_db_session, scope="function")]


@dataclass(frozen=True)
class PrincipalContext:
    user_id: UUID
    username: str
    sys_role: str
    workspace_id: UUID | None = None
    ws_role: str | None = None


async def current_user(
    request: Request,
    session: Session,
    credentials: Annotated[
        HTTPAuthorizationCredentials | None, Depends(HTTPBearer(auto_error=False))
    ],
) -> User:
    if not credentials:
        raise AuthError(401, "INVALID_TOKEN", "Bearer token required")
    claims = decode_access(request.app.state.settings, credentials.credentials)
    uid = UUID(claims["sub"])
    user = await session.get(User, uid)
    if (
        not user
        or user.status != "active"
        or user.token_version != claims["tv"]
        or await request.app.state.redis.exists(f"revoked_uid:{uid}")
    ):
        raise AuthError(401, "SESSION_REVOKED", "Session revoked")
    request.state.user_id = str(uid)
    if user.must_change_password and not (
        request.method == "POST"
        and request.scope["route"].path
        in {"/api/v1/auth/change-password", "/api/v1/auth/logout"}
    ):
        raise AuthError(
            403, "PASSWORD_CHANGE_REQUIRED", "Change the initial password first"
        )
    return user


Actor = Annotated[User, Depends(current_user)]


def require_sys_roles(*roles: str):
    async def guard(actor: Actor) -> User:
        if actor.sys_role not in roles:
            raise AuthError(403, "FORBIDDEN", "System role lacks permission")
        return actor

    return guard


def require_workspace_roles(*roles: str):
    async def guard(
        request: Request,
        actor: Actor,
        session: Session,
        workspace_id: Annotated[UUID, Header(alias="X-Workspace-ID")],
    ) -> PrincipalContext:
        if str(request.path_params.get("ws_id", workspace_id)) != str(workspace_id):
            raise AuthError(
                403, "WORKSPACE_MISMATCH", "Workspace header must match the route"
            )
        await bind_rls_user(session, actor.id)
        role = await session.scalar(
            text(
                "SELECT ws_role FROM public.workspace_members WHERE workspace_id=:ws AND user_id=:uid"
            ),
            {"ws": workspace_id, "uid": actor.id},
        )
        if not role or (roles and role not in roles):
            raise AuthError(403, "FORBIDDEN", "Workspace role lacks permission")
        return PrincipalContext(
            actor.id, actor.username, actor.sys_role, workspace_id, role
        )

    return guard
