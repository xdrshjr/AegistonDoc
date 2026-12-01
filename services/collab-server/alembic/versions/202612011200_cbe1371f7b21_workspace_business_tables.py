"""Add workspace business tables with forced row-level security."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "cbe1371f7b21"
down_revision = "036e9d77cd37"
branch_labels = None
depends_on = None


def workspace_columns(table: str):
    return (
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey(
                "public.workspaces.id",
                name=f"fk_{table}_workspace_id_workspaces",
                ondelete="CASCADE",
            ),
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name=f"pk_{table}"),
    )


def user_column(table: str, name: str, *, optional: bool = False):
    return sa.Column(
        name,
        sa.Uuid(),
        sa.ForeignKey(
            "public.users.id",
            name=f"fk_{table}_{name}_users",
            ondelete="CASCADE" if optional else "RESTRICT",
        ),
        nullable=optional,
    )


def document_reference(table: str):
    # The single-column FK clears document_id while retaining workspace_id.
    return (
        sa.Column(
            "document_id",
            sa.Uuid(),
            sa.ForeignKey(
                "public.documents.id",
                name=f"fk_{table}_document_id_documents",
                ondelete="SET NULL",
            ),
        ),
        sa.Index(f"ix_{table}_document_id", "document_id"),
        sa.ForeignKeyConstraint(
            ["workspace_id", "document_id"],
            ["public.documents.workspace_id", "public.documents.id"],
            name=f"fk_{table}_workspace_id_documents",
            deferrable=True,
            initially="DEFERRED",
        ),
    )


def enable_rls(table: str) -> None:
    read = "public.has_workspace_role(workspace_id)"
    write = "public.has_workspace_role(workspace_id, ARRAY['ws_owner', 'ws_editor'])"
    if table == "project_memories":
        privacy = " AND (scope <> 'user_preference' OR owner_user_id = public.current_app_user_id())"
        read += privacy
        write += privacy

    target = f"public.{table}"
    op.execute(f"ALTER TABLE {target} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {target} FORCE ROW LEVEL SECURITY")
    op.execute(f"CREATE POLICY workspace_read ON {target} FOR SELECT USING ({read})")
    op.execute(
        f"CREATE POLICY workspace_insert ON {target} FOR INSERT WITH CHECK ({write})"
    )
    op.execute(
        f"CREATE POLICY workspace_update ON {target} FOR UPDATE USING ({write}) WITH CHECK ({write})"
    )
    op.execute(f"CREATE POLICY workspace_delete ON {target} FOR DELETE USING ({write})")


def upgrade() -> None:
    op.create_table(
        "documents",
        *workspace_columns("documents"),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("doc_kind", sa.String(16), server_default="document", nullable=False),
        sa.Column("format", sa.String(16), server_default="docx", nullable=False),
        sa.Column("storage_key", sa.String(512)),
        sa.Column("content_sha256", sa.String(64)),
        sa.Column("size_bytes", sa.BigInteger(), server_default="0", nullable=False),
        sa.Column("version", sa.Integer(), server_default="0", nullable=False),
        sa.Column(
            "applied_op_ids",
            JSONB(),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column("status", sa.String(16), server_default="draft", nullable=False),
        user_column("documents", "created_by_id"),
        user_column("documents", "updated_by_id"),
        sa.UniqueConstraint("workspace_id", "id", name="uq_documents_workspace_id_id"),
        sa.Index(
            "ix_documents_workspace_kind_status", "workspace_id", "doc_kind", "status"
        ),
        sa.CheckConstraint(
            "doc_kind IN ('document', 'template')", name="ck_documents_doc_kind"
        ),
        sa.CheckConstraint(
            "format IN ('docx', 'markdown', 'latex')", name="ck_documents_format"
        ),
        sa.CheckConstraint(
            "status IN ('draft', 'active', 'archived')", name="ck_documents_status"
        ),
        sa.CheckConstraint(
            "version >= 0 AND size_bytes >= 0", name="ck_documents_content_version"
        ),
        sa.CheckConstraint(
            "jsonb_typeof(applied_op_ids) = 'array'", name="ck_documents_applied_op_ids"
        ),
        schema="public",
    )
    op.create_table(
        "chat_threads",
        *workspace_columns("chat_threads"),
        *document_reference("chat_threads"),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("agent_mode", sa.String(32), server_default="chat", nullable=False),
        sa.Column("status", sa.String(16), server_default="active", nullable=False),
        sa.Column("last_stream_id", sa.String(64)),
        user_column("chat_threads", "created_by_id"),
        sa.Index("ix_chat_threads_workspace_updated", "workspace_id", "updated_at"),
        schema="public",
    )
    op.create_table(
        "project_memories",
        *workspace_columns("project_memories"),
        *document_reference("project_memories"),
        sa.Column("scope", sa.String(32), nullable=False),
        user_column("project_memories", "owner_user_id", optional=True),
        sa.Column("memory_key", sa.String(255), nullable=False),
        sa.Column("content_markdown", sa.Text(), nullable=False),
        sa.Column(
            "metadata_json",
            JSONB(),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        sa.Index(
            "ix_project_memories_workspace_scope_key",
            "workspace_id",
            "scope",
            "memory_key",
        ),
        sa.Index("ix_project_memories_owner_user_id", "owner_user_id"),
        sa.CheckConstraint(
            "scope <> 'user_preference' OR owner_user_id IS NOT NULL",
            name="ck_project_memories_preference_owner",
        ),
        schema="public",
    )
    op.create_table(
        "datasets",
        *workspace_columns("datasets"),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("description", sa.Text()),
        sa.Column("file_format", sa.String(16), nullable=False),
        sa.Column("storage_key", sa.String(512), nullable=False),
        sa.Column("row_count", sa.BigInteger()),
        sa.Column(
            "columns_json",
            JSONB(),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column(
            "summary_json",
            JSONB(),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
        user_column("datasets", "created_by_id"),
        sa.Index("ix_datasets_workspace_name", "workspace_id", "name"),
        sa.CheckConstraint("row_count >= 0", name="ck_datasets_row_count"),
        schema="public",
    )
    for table in ("documents", "chat_threads", "project_memories", "datasets"):
        enable_rls(table)


def downgrade() -> None:
    for table in ("datasets", "project_memories", "chat_threads", "documents"):
        op.drop_table(table, schema="public")
