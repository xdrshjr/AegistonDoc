from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Request
from shared_py.auth.accounts import audit
from shared_py.auth.dependencies import (
    Actor,
    PrincipalContext,
    Session,
    require_sys_roles,
    require_workspace_roles,
)
from shared_py.auth.schemas import Name, Schema, WorkspaceInfo, WorkspaceRole
from shared_py.auth.security import AuthError
from shared_py.db.models import InviteCode, User
from shared_py.db.session import bind_rls_user, rls_session_scope
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Workspace, WorkspaceMember


async def create_space(session: AsyncSession, user: User, name: str, kind: str):
    await bind_rls_user(session, user.id)
    ws = Workspace(id=uuid4(), owner_id=user.id, name=name, ws_type=kind)
    session.add(ws)
    await session.flush()
    session.add(
        WorkspaceMember(workspace_id=ws.id, user_id=user.id, ws_role="ws_owner")
    )
    await session.flush()
    return {
        "id": ws.id,
        "name": name,
        "ws_type": kind,
        "owner_id": user.id,
        "ws_role": "ws_owner",
    }


async def check_target(session: AsyncSession, issuer: UUID, ws_id: UUID):
    await bind_rls_user(session, issuer)
    ws = await session.scalar(
        select(Workspace)
        .where(
            Workspace.id == ws_id,
            Workspace.ws_type == "team",
            Workspace.archived_at.is_(None),
        )
        .with_for_update()
    )
    membership = await session.get(WorkspaceMember, (ws_id, issuer))
    if not ws or not membership or membership.ws_role != "ws_owner":
        raise AuthError(403, "FORBIDDEN", "A team workspace owner is required")
    return ws


async def provision(session: AsyncSession, user: User, invite: InviteCode | None):
    await create_space(session, user, user.display_name, "personal")
    if invite and invite.target_workspace_id:
        if invite.created_by_id is None:
            raise AuthError(403, "INVALID_INVITE", "Invitation issuer unavailable")
        issuer = await session.get(User, invite.created_by_id)
        if not issuer or issuer.sys_role != "sys_admin" or issuer.status != "active":
            raise AuthError(403, "INVALID_INVITE", "Invitation issuer unavailable")
        await check_target(session, issuer.id, invite.target_workspace_id)
        session.add(
            WorkspaceMember(
                workspace_id=invite.target_workspace_id,
                user_id=user.id,
                ws_role=invite.target_ws_role or "ws_editor",
            )
        )
        await session.flush()


async def list_visible(session: AsyncSession, uid: UUID):
    query = (
        select(
            Workspace.id,
            Workspace.name,
            Workspace.ws_type,
            Workspace.owner_id,
            WorkspaceMember.ws_role,
        )
        .join(WorkspaceMember)
        .where(WorkspaceMember.user_id == uid)
        .order_by(Workspace.created_at, Workspace.id)
    )
    return (await session.execute(query)).mappings().all()


router = APIRouter(prefix="/api/v1/workspaces", tags=["workspaces"])


class CreateWorkspace(Schema):
    name: Name


class MemberRole(Schema):
    ws_role: WorkspaceRole


class MemberInfo(MemberRole):
    user_id: UUID


Owner = Annotated[PrincipalContext, Depends(require_workspace_roles("ws_owner"))]
Member = Annotated[PrincipalContext, Depends(require_workspace_roles())]
Writer = Annotated[
    PrincipalContext, Depends(require_workspace_roles("ws_owner", "ws_editor"))
]


def workspace_id(principal: PrincipalContext) -> UUID:
    if principal.workspace_id is None:
        raise AuthError(403, "FORBIDDEN", "A workspace is required")
    return principal.workspace_id


@router.get("", operation_id="listWorkspaces", response_model=list[WorkspaceInfo])
async def workspaces(request: Request, actor: Actor):
    async with rls_session_scope(
        request.app.state.db.session_factory, actor.id
    ) as session:
        return await list_visible(session, actor.id)


@router.post("", operation_id="createWorkspace", response_model=WorkspaceInfo)
async def create(
    data: CreateWorkspace,
    request: Request,
    session: Session,
    actor: Annotated[User, Depends(require_sys_roles("sys_admin", "researcher"))],
):
    space = await create_space(session, actor, data.name, "team")
    audit(
        session,
        request,
        actor.id,
        "workspace.create",
        "workspace",
        space["id"],
        space["id"],
    )
    return space


@router.get(
    "/{ws_id}/members", operation_id="listMembers", response_model=list[MemberInfo]
)
async def members(ws_id: UUID, request: Request, member: Member):
    async with rls_session_scope(
        request.app.state.db.session_factory, member.user_id
    ) as session:
        return (
            await session.scalars(
                select(WorkspaceMember)
                .where(WorkspaceMember.workspace_id == ws_id)
                .order_by(WorkspaceMember.joined_at, WorkspaceMember.user_id)
            )
        ).all()


@router.post("/{ws_id}/members", operation_id="addMember", response_model=MemberInfo)
async def add(
    ws_id: UUID, data: MemberInfo, request: Request, actor: Owner, session: Session
):
    await check_target(session, actor.user_id, ws_id)
    if not await session.get(User, data.user_id):
        raise AuthError(404, "USER_NOT_FOUND", "User not found")
    if await session.get(WorkspaceMember, (ws_id, data.user_id)):
        raise AuthError(409, "ALREADY_MEMBER", "User is already a member")
    member = WorkspaceMember(workspace_id=ws_id, **data.model_dump())
    session.add(member)
    audit(
        session,
        request,
        actor.user_id,
        "workspace.member.add",
        "user",
        data.user_id,
        ws_id,
        ws_role=data.ws_role,
    )
    return member


async def editable_member(session, actor, ws_id, uid, new_role):
    await check_target(session, actor.user_id, ws_id)
    member = await session.get(WorkspaceMember, (ws_id, uid))
    if not member:
        raise AuthError(404, "MEMBER_NOT_FOUND", "Member not found")
    if member.ws_role == "ws_owner" and new_role != "ws_owner":
        owners = await session.scalar(
            select(func.count())
            .select_from(WorkspaceMember)
            .where(
                WorkspaceMember.workspace_id == ws_id,
                WorkspaceMember.ws_role == "ws_owner",
            )
        )
        if owners == 1:
            raise AuthError(409, "LAST_OWNER", "A team requires an owner")
    return member


@router.patch(
    "/{ws_id}/members/{member_user_id}",
    operation_id="updateMember",
    response_model=MemberInfo,
)
async def patch(
    ws_id: UUID,
    member_user_id: UUID,
    data: MemberRole,
    request: Request,
    actor: Owner,
    session: Session,
):
    member = await editable_member(session, actor, ws_id, member_user_id, data.ws_role)
    member.ws_role = data.ws_role
    audit(
        session,
        request,
        actor.user_id,
        "workspace.member.update",
        "user",
        member_user_id,
        ws_id,
        ws_role=data.ws_role,
    )
    return member


@router.delete(
    "/{ws_id}/members/{member_user_id}", operation_id="removeMember", status_code=204
)
async def remove(
    ws_id: UUID, member_user_id: UUID, request: Request, actor: Owner, session: Session
):
    member = await editable_member(session, actor, ws_id, member_user_id, None)
    await session.delete(member)
    audit(
        session,
        request,
        actor.user_id,
        "workspace.member.remove",
        "user",
        member_user_id,
        ws_id,
    )
