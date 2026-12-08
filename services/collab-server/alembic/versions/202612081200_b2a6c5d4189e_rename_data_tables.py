"""Rename Collab datasets to data tables."""

from alembic import op

revision = "b2a6c5d4189e"
down_revision = "e421bb9af830"
branch_labels = None
depends_on = None


def _rename(
    source: str, target: str, *, old_policy_suffix: str, new_policy_suffix: str
) -> None:
    # Renaming the relation preserves its rows, RLS flags, policies, and grants.
    op.rename_table(source, target, schema="public")
    table = f"public.{target}"
    for prefix, suffix in (
        ("pk", ""),
        ("fk", "_workspace_id_workspaces"),
        ("fk", "_created_by_id_users"),
        ("ck", "_row_count"),
    ):
        op.execute(
            f"ALTER TABLE {table} RENAME CONSTRAINT "
            f"{prefix}_{source}{suffix} TO {prefix}_{target}{suffix}"
        )
    op.execute(
        f"ALTER INDEX public.ix_{source}_workspace_name "
        f"RENAME TO ix_{target}_workspace_name"
    )
    for action in ("read", "insert", "update", "delete"):
        policy = f"workspace_{action}"
        op.execute(
            f"ALTER POLICY {policy}{old_policy_suffix} ON {table} "
            f"RENAME TO {policy}{new_policy_suffix}"
        )


def upgrade() -> None:
    _rename(
        "datasets",
        "data_tables",
        old_policy_suffix="",
        new_policy_suffix="_data_tables",
    )


def downgrade() -> None:
    _rename(
        "data_tables",
        "datasets",
        old_policy_suffix="_data_tables",
        new_policy_suffix="",
    )
