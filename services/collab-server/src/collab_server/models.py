from datetime import datetime
from uuid import UUID, uuid4

from shared_py.db.base import Base
from shared_py.db.models import User
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    MetaData,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class CollabBase(DeclarativeBase):
    metadata = MetaData(
        schema="public", naming_convention=Base.metadata.naming_convention
    )


class KBConnection(CollabBase):
    __tablename__ = "kb_connections"

    connection_key: Mapped[str] = mapped_column(
        String(32), primary_key=True, server_default="default"
    )
    base_url: Mapped[str] = mapped_column(String(2048))
    api_key_encrypted: Mapped[str | None] = mapped_column(Text)
    key_prefix: Mapped[str | None] = mapped_column(String(32))
    enabled: Mapped[bool] = mapped_column(server_default=text("true"))
    timeout_seconds: Mapped[int] = mapped_column(server_default="20")
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_test_ok: Mapped[bool | None]
    last_test_detail: Mapped[str | None] = mapped_column(Text)
    last_test_latency_ms: Mapped[int | None]
    updated_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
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


class WorkspaceRecord:
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    workspace_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.workspaces.id", ondelete="CASCADE")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class Document(WorkspaceRecord, CollabBase):
    __tablename__ = "documents"
    __table_args__ = (
        UniqueConstraint("workspace_id", "id"),
        Index(
            "ix_documents_workspace_kind_status", "workspace_id", "doc_kind", "status"
        ),
        CheckConstraint("doc_kind IN ('document', 'template')", name="doc_kind"),
        CheckConstraint("format IN ('docx', 'markdown', 'latex')", name="format"),
        CheckConstraint("status IN ('draft', 'active', 'archived')", name="status"),
        CheckConstraint("version >= 0 AND size_bytes >= 0", name="content_version"),
        CheckConstraint(
            "jsonb_typeof(applied_op_ids) = 'array'", name="applied_op_ids"
        ),
    )

    title: Mapped[str] = mapped_column(String(255))
    doc_kind: Mapped[str] = mapped_column(String(16), server_default="document")
    format: Mapped[str] = mapped_column(String(16), server_default="docx")
    storage_key: Mapped[str | None] = mapped_column(String(512))
    content_sha256: Mapped[str | None] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(BigInteger, server_default="0")
    version: Mapped[int] = mapped_column(server_default="0")
    applied_op_ids: Mapped[list[str]] = mapped_column(
        JSONB, server_default=text("'[]'::jsonb")
    )
    status: Mapped[str] = mapped_column(String(16), server_default="draft")
    created_by_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="RESTRICT")
    )
    updated_by_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="RESTRICT")
    )


def document_workspace_fk() -> ForeignKeyConstraint:
    # Defer the same-workspace check so the document_id FK can first SET NULL.
    return ForeignKeyConstraint(
        ["workspace_id", "document_id"],
        ["public.documents.workspace_id", "public.documents.id"],
        deferrable=True,
        initially="DEFERRED",
    )


class ChatThread(WorkspaceRecord, CollabBase):
    __tablename__ = "chat_threads"
    __table_args__ = (
        document_workspace_fk(),
        Index("ix_chat_threads_workspace_updated", "workspace_id", "updated_at"),
    )

    document_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.documents.id", ondelete="SET NULL"), index=True
    )
    title: Mapped[str] = mapped_column(String(255))
    agent_mode: Mapped[str] = mapped_column(String(32), server_default="chat")
    status: Mapped[str] = mapped_column(String(16), server_default="active")
    last_stream_id: Mapped[str | None] = mapped_column(String(64))
    created_by_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="RESTRICT")
    )


class ProjectMemory(WorkspaceRecord, CollabBase):
    __tablename__ = "project_memories"
    __table_args__ = (
        document_workspace_fk(),
        Index(
            "ix_project_memories_workspace_scope_key",
            "workspace_id",
            "scope",
            "memory_key",
        ),
        CheckConstraint(
            "scope <> 'user_preference' OR owner_user_id IS NOT NULL",
            name="preference_owner",
        ),
    )

    document_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.documents.id", ondelete="SET NULL"), index=True
    )
    scope: Mapped[str] = mapped_column(String(32))
    owner_user_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="CASCADE"), index=True
    )
    memory_key: Mapped[str] = mapped_column(String(255))
    content_markdown: Mapped[str] = mapped_column(Text)
    metadata_json: Mapped[dict[str, object]] = mapped_column(
        JSONB, server_default=text("'{}'::jsonb")
    )


class DataTable(WorkspaceRecord, CollabBase):
    __tablename__ = "data_tables"
    __table_args__ = (
        Index("ix_data_tables_workspace_name", "workspace_id", "name"),
        CheckConstraint("row_count >= 0", name="row_count"),
    )

    name: Mapped[str] = mapped_column(String(255))
    description: Mapped[str | None] = mapped_column(Text)
    file_format: Mapped[str] = mapped_column(String(16))
    storage_key: Mapped[str] = mapped_column(String(512))
    row_count: Mapped[int | None] = mapped_column(BigInteger)
    columns_json: Mapped[list[dict[str, object]]] = mapped_column(
        JSONB, server_default=text("'[]'::jsonb")
    )
    summary_json: Mapped[dict[str, object]] = mapped_column(
        JSONB, server_default=text("'{}'::jsonb")
    )
    created_by_id: Mapped[UUID] = mapped_column(
        ForeignKey(User.id, ondelete="RESTRICT")
    )
