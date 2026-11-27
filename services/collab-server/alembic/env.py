from alembic import context
from collab_server.models import CollabBase
from shared_py.config import get_collab_settings
from shared_py.db.migrations import run_migrations
from shared_py.db.models import shared_metadata

run_migrations(
    context.config.get_main_option("sqlalchemy.url")
    or get_collab_settings().migration_database_url,
    [shared_metadata, CollabBase.metadata],
)
