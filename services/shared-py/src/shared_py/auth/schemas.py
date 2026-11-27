from datetime import datetime
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    model_validator,
)

from .security import PASSWORD_PATTERN, validate_password

type CollabRole = Literal["sys_admin", "researcher", "auditor"]
type KbRole = Literal["kb_admin", "kb_editor", "kb_viewer"]
type WorkspaceRole = Literal["ws_owner", "ws_editor", "ws_viewer"]
type Status = Literal["active", "locked", "disabled"]
Username = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^\S+$")]
Name = Annotated[str, Field(min_length=1, max_length=128)]
Department = Annotated[str, Field(max_length=128)]
Password = Annotated[str, Field(min_length=10, max_length=64, pattern=PASSWORD_PATTERN)]


class Schema(BaseModel):
    model_config = ConfigDict(from_attributes=True, extra="forbid")


class Profile(Schema):
    username: Username
    display_name: Name
    department: Department = ""


class LoginRequest(Schema):
    username: Username
    password: str = Field(max_length=64, repr=False)


class RegisterRequest(Profile):
    invite_code: str
    password: Password = Field(repr=False)

    @model_validator(mode="after")
    def check_username(self) -> Self:
        validate_password(self.password, self.username)
        return self


class ChangePasswordRequest(Schema):
    old_password: str = Field(max_length=64, repr=False)
    new_password: Password = Field(repr=False)

    @model_validator(mode="after")
    def check_change(self) -> Self:
        if self.old_password == self.new_password:
            raise ValueError("Choose a different password")
        return self


class CreateUser[R](Profile):
    sys_role: R


class PatchUser[R](Schema):
    display_name: Name | None = None
    department: Department | None = None
    sys_role: R | None = None
    status: Status | None = None

    @model_validator(mode="after")
    def reject_null(self) -> Self:
        if any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("Updated fields must have a value")
        return self


class UserInfo[R](CreateUser[R]):
    id: UUID
    status: Status
    must_change_password: bool


class WorkspaceInfo(Schema):
    id: UUID
    name: str
    ws_type: Literal["team", "personal"]
    ws_role: WorkspaceRole
    owner_id: UUID


class CollabMe(UserInfo[CollabRole]):
    workspaces: list[WorkspaceInfo]


class TokenResponse[R](Schema):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    must_change_password: bool
    user: UserInfo[R]


class Receipt[R](Schema):
    user: UserInfo[R]
    initial_password: str


class InviteRequest[R](Schema):
    preset_role: R
    max_uses: int = Field(default=1, ge=1, le=2147483647)
    expires_at: AwareDatetime | None = None


class CollabInviteRequest(InviteRequest[CollabRole]):
    target_workspace_id: UUID | None = None
    target_ws_role: WorkspaceRole | None = None

    @model_validator(mode="after")
    def check_target(self) -> Self:
        if self.target_ws_role and not self.target_workspace_id:
            raise ValueError("Workspace role requires a target workspace")
        return self


class InviteInfo[R](InviteRequest[R]):
    id: UUID
    code: str
    used_count: int
    revoked_at: datetime | None


class CollabInviteInfo(InviteInfo[CollabRole]):
    target_workspace_id: UUID | None
    target_ws_role: WorkspaceRole | None


class Page[T](Schema):
    items: list[T]
    total: int


class AuditInfo(Schema):
    id: UUID
    actor_user_id: UUID | None
    actor_type: str
    action: str
    resource_type: str
    resource_id: str | None
    workspace_id: UUID | None
    trace_id: str | None
    created_at: datetime
    details: dict[str, Any]


class ErrorInfo(Schema):
    id: UUID
    service: str
    level: str
    message: str
    stack_trace: str | None
    trace_id: str | None
    created_at: datetime
