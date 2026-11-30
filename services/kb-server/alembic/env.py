from alembic import context
from kb_server.models import KbBase
from shared_py.config import get_kb_settings
from shared_py.db.migrations import run_migrations
from shared_py.db.models import shared_metadata

run_migrations(
    context.config.get_main_option("sqlalchemy.url")
    or get_kb_settings().migration_database_url,
    [shared_metadata, KbBase.metadata],
)
