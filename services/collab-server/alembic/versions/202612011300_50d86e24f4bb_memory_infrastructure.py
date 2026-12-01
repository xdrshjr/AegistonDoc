"""Provision PGroonga search and scoped LangGraph persistence."""

import sqlalchemy as sa
from alembic import op

revision = "50d86e24f4bb"
down_revision = "cbe1371f7b21"
branch_labels = None
depends_on = None

_CHECKPOINT_TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")
_WRITERS = "ARRAY['ws_owner', 'ws_editor']"

# Freeze the 3.2.1 PostgresSaver and PostgresStore schema in this revision.
# Application connections never run upstream setup() or receive DDL privileges.
_LANGGRAPH_DDL = (
    "CREATE TABLE collab_memory.checkpoint_migrations (v integer PRIMARY KEY)",
    "INSERT INTO collab_memory.checkpoint_migrations SELECT generate_series(0, 9)",
    """
    CREATE TABLE collab_memory.checkpoints (
        thread_id text NOT NULL,
        checkpoint_ns text NOT NULL DEFAULT '',
        checkpoint_id text NOT NULL,
        parent_checkpoint_id text,
        type text,
        checkpoint jsonb NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}',
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
    )
    """,
    """
    CREATE TABLE collab_memory.checkpoint_blobs (
        thread_id text NOT NULL,
        checkpoint_ns text NOT NULL DEFAULT '',
        channel text NOT NULL,
        version text NOT NULL,
        type text NOT NULL,
        blob bytea,
        PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
    )
    """,
    """
    CREATE TABLE collab_memory.checkpoint_writes (
        thread_id text NOT NULL,
        checkpoint_ns text NOT NULL DEFAULT '',
        checkpoint_id text NOT NULL,
        task_id text NOT NULL,
        task_path text NOT NULL DEFAULT '',
        idx integer NOT NULL,
        channel text NOT NULL,
        type text,
        blob bytea NOT NULL,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
    )
    """,
    "CREATE TABLE collab_memory.store_migrations (v integer PRIMARY KEY)",
    "INSERT INTO collab_memory.store_migrations SELECT generate_series(0, 3)",
    """
    CREATE TABLE collab_memory.store (
        prefix text NOT NULL,
        key text NOT NULL,
        value jsonb NOT NULL,
        created_at timestamptz DEFAULT CURRENT_TIMESTAMP,
        updated_at timestamptz DEFAULT CURRENT_TIMESTAMP,
        expires_at timestamptz,
        ttl_minutes integer,
        PRIMARY KEY (prefix, key)
    )
    """,
    "CREATE INDEX store_prefix_idx ON collab_memory.store (prefix text_pattern_ops)",
    "CREATE INDEX idx_store_expires_at ON collab_memory.store (expires_at) WHERE expires_at IS NOT NULL",
)


def scope_table(table: str, read: str, write: str) -> None:
    target = f"collab_memory.{table}"
    op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {target} TO app_user")
    op.execute(f"ALTER TABLE {target} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {target} FORCE ROW LEVEL SECURITY")
    op.execute(f"CREATE POLICY memory_read ON {target} FOR SELECT USING ({read})")
    op.execute(
        f"CREATE POLICY memory_write ON {target} FOR ALL USING ({write}) WITH CHECK ({write})"
    )


def upgrade() -> None:
    # PGroonga is provisioned with the database, including on development and test instances.
    op.execute(
        "CREATE INDEX ix_project_memories_pgroonga ON public.project_memories "
        "USING pgroonga ((ARRAY[memory_key::text, content_markdown]) public.pgroonga_text_array_full_text_search_ops_v2)"
    )
    op.create_index(
        "uq_project_memories_workspace_file",
        "project_memories",
        ["workspace_id", "scope", "memory_key"],
        schema="public",
        unique=True,
        postgresql_where=sa.text("scope <> 'user_preference'"),
    )
    op.create_index(
        "uq_project_memories_user_preference",
        "project_memories",
        ["workspace_id", "owner_user_id", "scope", "memory_key"],
        schema="public",
        unique=True,
        postgresql_where=sa.text("scope = 'user_preference'"),
    )

    op.execute("CREATE SCHEMA collab_memory")
    op.execute("GRANT USAGE ON SCHEMA collab_memory TO app_user")
    for ddl in _LANGGRAPH_DDL:
        op.execute(ddl)
    for table in _CHECKPOINT_TABLES:
        op.execute(
            f"CREATE INDEX {table}_thread_id_idx ON collab_memory.{table} (thread_id)"
        )
        thread_predicate = (
            "SELECT 1 FROM public.chat_threads AS thread "
            "WHERE thread.id = nullif(current_setting('app.memory_thread_id', true), '')::uuid "
            "AND thread_id = thread.workspace_id::text || ':' || thread.id::text"
        )
        scope_table(
            table,
            f"EXISTS ({thread_predicate})",
            f"EXISTS ({thread_predicate} AND public.has_workspace_role(thread.workspace_id, {_WRITERS}))",
        )

    workspace = "nullif(current_setting('app.memory_workspace_id', true), '')::uuid"
    private = f"prefix = 'preferences.' || ({workspace})::text || '.' || public.current_app_user_id()::text"
    scope_table(
        "store",
        f"{private} AND public.has_workspace_role({workspace})",
        f"{private} AND public.has_workspace_role({workspace}, {_WRITERS})",
    )


def downgrade() -> None:
    op.execute("DROP SCHEMA collab_memory CASCADE")
    for index in (
        "uq_project_memories_user_preference",
        "uq_project_memories_workspace_file",
        "ix_project_memories_pgroonga",
    ):
        op.drop_index(index, table_name="project_memories", schema="public")
