"""Persist the Collab knowledge base connection override."""

import sqlalchemy as sa
from alembic import op

revision = "e421bb9af830"
down_revision = "50d86e24f4bb"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "kb_connections",
        sa.Column(
            "connection_key", sa.String(32), server_default="default", primary_key=True
        ),
        sa.Column("base_url", sa.String(2048), nullable=False),
        sa.Column("api_key_encrypted", sa.Text()),
        sa.Column("key_prefix", sa.String(32)),
        sa.Column("enabled", sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column("timeout_seconds", sa.Integer(), server_default="20", nullable=False),
        sa.Column("last_tested_at", sa.DateTime(timezone=True)),
        sa.Column("last_test_ok", sa.Boolean()),
        sa.Column("last_test_detail", sa.Text()),
        sa.Column("last_test_latency_ms", sa.Integer()),
        sa.Column(
            "updated_by_id",
            sa.Uuid(),
            sa.ForeignKey("public.users.id", ondelete="SET NULL"),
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
        schema="public",
    )
    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON public.kb_connections TO app_user"
    )


def downgrade() -> None:
    op.drop_table("kb_connections", schema="public")
