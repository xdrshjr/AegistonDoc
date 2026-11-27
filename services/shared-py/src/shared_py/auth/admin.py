import csv
import io
import secrets
from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response, UploadFile
from pydantic import AwareDatetime, ValidationError
from sqlalchemy import func, or_, select

from shared_py.db.models import AuditLog, InviteCode, SystemErrorLog, User

from .accounts import audit, create_account, force_revoke, locked_user
from .dependencies import Session, require_sys_roles
from .schemas import (
    AuditInfo,
    CollabInviteInfo,
    CollabInviteRequest,
    CreateUser,
    ErrorInfo,
    InviteInfo,
    InviteRequest,
    KbRole,
    Page,
    PatchUser,
    Receipt,
    UserInfo,
)
from .security import AuthError, initial_password


class Pagination:
    def __init__(
        self,
        page: Annotated[int, Query(ge=1)] = 1,
        page_size: Annotated[int, Query(ge=1, le=200)] = 50,
    ):
        self.offset = (page - 1) * page_size
        self.limit = page_size

    async def fetch(self, session, query, model):
        total = await session.scalar(select(func.count()).select_from(query.subquery()))
        items = await session.scalars(
            query.order_by(model.created_at.desc(), model.id)
            .offset(self.offset)
            .limit(self.limit)
        )
        return {"total": total, "items": items.all()}


Paging = Annotated[Pagination, Depends()]


async def provision(request, session, data):
    password = initial_password(data.username)
    user = await create_account(
        request.app, session, **data.model_dump(), password=password, must_change=True
    )
    return {"user": user, "initial_password": password}


def admin_router(role_type, admin_role: str, collab: bool):
    router = APIRouter(prefix="/api/v1/admin", tags=["admin"])
    admin = Depends(require_sys_roles(admin_role))
    reader = Depends(
        require_sys_roles(admin_role, "auditor")
        if collab
        else require_sys_roles(admin_role)
    )
    create_model = CreateUser[role_type]
    patch_model = PatchUser[role_type]
    invite_model = CollabInviteRequest if collab else InviteRequest[role_type]
    if collab:
        invite_info = CollabInviteInfo
        invite_page = Page[CollabInviteInfo]
    else:
        invite_info = InviteInfo[KbRole]
        invite_page = Page[InviteInfo[KbRole]]

    @router.get(
        "/users", operation_id="listUsers", response_model=Page[UserInfo[role_type]]
    )
    async def users(
        session: Session, paging: Paging, q: str | None = None, actor: User = admin
    ):
        query = select(User)
        if q:
            query = query.where(
                or_(
                    *(
                        column.icontains(q, autoescape=True)
                        for column in (
                            User.username,
                            User.display_name,
                            User.department,
                        )
                    )
                )
            )
        return await paging.fetch(session, query, User)

    @router.post("/users", operation_id="createUser", response_model=Receipt[role_type])
    async def create(
        data: create_model,  # pyright: ignore[reportInvalidTypeForm] -- service-specific request schema
        request: Request,
        response: Response,
        session: Session,
        actor: User = admin,
    ):
        receipt = await provision(request, session, data)
        audit(
            session, request, actor.id, "admin.user.create", "user", receipt["user"].id
        )
        response.headers["Cache-Control"] = "no-store"
        return receipt

    @router.post(
        "/users/import-csv",
        operation_id="importUsersCsv",
        response_model=list[Receipt[role_type]],
    )
    async def import_csv(
        file: UploadFile,
        request: Request,
        response: Response,
        session: Session,
        actor: User = admin,
    ):
        try:
            rows = csv.DictReader(
                io.StringIO((await file.read()).decode("utf-8-sig"), newline=""),
                strict=True,
            )
            fields = ("username", "display_name", "department", "sys_role")
            if sorted(rows.fieldnames or []) != sorted(fields):
                raise ValueError
            profiles = [create_model.model_validate(row) for row in rows]
            if not profiles:
                raise ValueError
        except (UnicodeError, csv.Error, ValueError, ValidationError):
            raise AuthError(
                422, "INVALID_CSV", "Invalid CSV header, encoding or user profile"
            ) from None
        receipts = [await provision(request, session, data) for data in profiles]
        audit(
            session,
            request,
            actor.id,
            "admin.users.import_csv",
            "user",
            count=len(receipts),
        )
        response.headers["Cache-Control"] = "no-store"
        return receipts

    @router.patch(
        "/users/{user_id}",
        operation_id="updateUser",
        response_model=UserInfo[role_type],
    )
    async def patch(
        user_id: UUID,
        data: patch_model,  # pyright: ignore[reportInvalidTypeForm] -- service-specific request schema
        request: Request,
        session: Session,
        actor: User = admin,
    ):
        changes = data.model_dump(exclude_unset=True)
        if user_id == actor.id and (
            changes.get("status", "active") != "active"
            or changes.get("sys_role", admin_role) != admin_role
        ):
            raise AuthError(403, "SELF_PROTECTION", "Cannot disable or demote yourself")
        user = await locked_user(session, user_id)
        for key, value in changes.items():
            setattr(user, key, value)
        if changes.get("status") in {"locked", "disabled"}:
            await force_revoke(request, session, user)
        audit(
            session,
            request,
            actor.id,
            "admin.user.update",
            "user",
            user.id,
            changes=changes,
        )
        return user

    @router.post(
        "/users/{user_id}/reset-password",
        operation_id="resetPassword",
        response_model=Receipt[role_type],
    )
    async def reset(
        user_id: UUID,
        request: Request,
        response: Response,
        session: Session,
        actor: User = admin,
    ):
        from starlette.concurrency import run_in_threadpool

        from .security import password_hasher

        user = await locked_user(session, user_id)
        password = initial_password(user.username)
        user.password_hash = await run_in_threadpool(password_hasher.hash, password)
        user.must_change_password = True
        await force_revoke(request, session, user)
        audit(session, request, actor.id, "admin.user.reset_password", "user", user_id)
        response.headers["Cache-Control"] = "no-store"
        return {"user": user, "initial_password": password}

    @router.get(
        "/invite-codes",
        operation_id="listInviteCodes",
        response_model=invite_page,
    )
    async def invites(
        request: Request, session: Session, paging: Paging, actor: User = admin
    ):
        audit(session, request, actor.id, "admin.invites.list", "invite_code")
        return await paging.fetch(session, select(InviteCode), InviteCode)

    @router.post(
        "/invite-codes", operation_id="createInviteCode", response_model=invite_info
    )
    async def invite(
        data: invite_model,  # pyright: ignore[reportInvalidTypeForm]  # ty: ignore[invalid-type-form]  # FastAPI reads the service-specific model at runtime.
        request: Request,
        session: Session,
        actor: User = admin,
    ):
        if getattr(data, "target_workspace_id", None):
            await request.app.state.spaces.check_target(
                session, actor.id, data.target_workspace_id
            )
        record = InviteCode(
            **data.model_dump(), created_by_id=actor.id, code=secrets.token_urlsafe(24)
        )
        session.add(record)
        await session.flush()
        audit(
            session, request, actor.id, "admin.invite.create", "invite_code", record.id
        )
        return record

    @router.delete(
        "/invite-codes/{invite_id}", operation_id="revokeInviteCode", status_code=204
    )
    async def revoke(
        invite_id: UUID, request: Request, session: Session, actor: User = admin
    ):
        record = await session.get(InviteCode, invite_id, with_for_update=True)
        if record is None:
            raise AuthError(404, "INVITE_NOT_FOUND", "Invitation not found")
        record.revoked_at = datetime.now(UTC)
        audit(
            session, request, actor.id, "admin.invite.revoke", "invite_code", invite_id
        )

    @router.get(
        "/audit-logs", operation_id="listAuditLogs", response_model=Page[AuditInfo]
    )
    async def audit_logs(
        session: Session,
        paging: Paging,
        start_time: AwareDatetime | None = None,
        end_time: AwareDatetime | None = None,
        actor_user_id: UUID | None = None,
        actor_type: str | None = None,
        action: str | None = None,
        resource_type: str | None = None,
        trace_id: str | None = None,
        actor: User = reader,
    ):
        query = select(AuditLog)
        for column, value in (
            (AuditLog.actor_user_id, actor_user_id),
            (AuditLog.actor_type, actor_type),
            (AuditLog.action, action),
            (AuditLog.resource_type, resource_type),
            (AuditLog.trace_id, trace_id),
        ):
            if value is not None:
                query = query.where(column == value)
        if start_time:
            query = query.where(AuditLog.created_at >= start_time)
        if end_time:
            query = query.where(AuditLog.created_at <= end_time)
        return await paging.fetch(session, query, AuditLog)

    @router.get(
        "/error-logs", operation_id="listErrorLogs", response_model=Page[ErrorInfo]
    )
    async def error_logs(
        session: Session,
        paging: Paging,
        service: str | None = None,
        trace_id: str | None = None,
        q: str | None = None,
        actor: User = reader,
    ):
        query = select(SystemErrorLog)
        if service:
            query = query.where(SystemErrorLog.service == service)
        if trace_id:
            query = query.where(SystemErrorLog.trace_id == trace_id)
        if q:
            query = query.where(
                or_(
                    SystemErrorLog.message.bool_op("&@")(q),
                    SystemErrorLog.stack_trace.bool_op("&@")(q),
                )
            )
        return await paging.fetch(session, query, SystemErrorLog)

    return router
