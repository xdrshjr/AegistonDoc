from datetime import datetime
from uuid import UUID, uuid4

from shared_py.db.base import Base
from shared_py.db.models import User
from sqlalchemy import DateTime, ForeignKey, MetaData, String, func
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class CollabBase(DeclarativeBase):
    metadata = MetaData(
        schema="public", naming_convention=Base.metadata.naming_convention
    )


class Workspace(CollabBase):
    __tablename__ = "workspaces"
    # SELECT (including INSERT RETURNING) requires the first membership to exist.
    __table_args__ = {"implicit_returning": False}  # noqa: RUF012 -- SQLAlchemy table options

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(128))
    ws_type: Mapped[str] = mapped_column(String(32))
    owner_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="RESTRICT"), index=True
    )
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class WorkspaceMember(CollabBase):
    __tablename__ = "workspace_members"
    __table_args__ = {"implicit_returning": False}  # noqa: RUF012 -- SQLAlchemy table options

    workspace_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.workspaces.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="CASCADE"), primary_key=True
    )
    ws_role: Mapped[str] = mapped_column(String(32))
    joined_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
