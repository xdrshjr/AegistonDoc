"""initial kb schema"""

from shared_py.db import initial_schema_v1

revision = "543994fdca0e"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    initial_schema_v1.upgrade()


def downgrade() -> None:
    initial_schema_v1.downgrade()
