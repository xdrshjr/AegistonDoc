"""Allow full canonical names in compound conflict keys."""

import sqlalchemy as sa
from alembic import op

revision = "4c2cb886c329"
down_revision = "6b37a24cf819"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column(
        "kb_conflicts",
        "metric_key",
        existing_type=sa.String(256),
        type_=sa.Text(),
        schema="public",
    )


def downgrade() -> None:
    op.alter_column(
        "kb_conflicts",
        "metric_key",
        existing_type=sa.Text(),
        type_=sa.String(256),
        schema="public",
    )
