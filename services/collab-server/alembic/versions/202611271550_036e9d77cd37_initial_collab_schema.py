"""initial collab schema"""

import sqlalchemy as sa
from alembic import op
from shared_py.db import initial_schema_v1

revision = "036e9d77cd37"
down_revision = None
branch_labels = None
depends_on = None


def enable_workspace_rls() -> None:
    op.execute("""
        CREATE FUNCTION public.current_app_user_id() RETURNS uuid
        LANGUAGE sql STABLE AS $$
            SELECT nullif(current_setting('app.current_user_id', true), '')::uuid
        $$
    """)
    op.execute("""
        CREATE FUNCTION public.has_workspace_role(target_ws_id uuid, allowed_roles text[] DEFAULT NULL)
        RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT EXISTS (
                SELECT FROM public.workspace_members
                WHERE workspace_id = target_ws_id AND user_id = public.current_app_user_id()
                  AND (allowed_roles IS NULL OR ws_role = ANY(allowed_roles))
            )
        $$
    """)
    # Before the first membership exists, the new workspace is invisible to its creator.
    op.execute("""
        CREATE FUNCTION public.is_workspace_creator(target_ws_id uuid)
        RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT EXISTS (
                SELECT FROM public.workspaces
                WHERE id = target_ws_id AND owner_id = public.current_app_user_id()
            )
        $$
    """)
    for signature in ("has_workspace_role(uuid, text[])", "is_workspace_creator(uuid)"):
        op.execute(f"REVOKE ALL ON FUNCTION public.{signature} FROM PUBLIC")
        op.execute(f"GRANT EXECUTE ON FUNCTION public.{signature} TO app_user")

    for table in ("workspaces", "workspace_members"):
        op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE public.{table} FORCE ROW LEVEL SECURITY")

    workspace_owner = "public.has_workspace_role(id, ARRAY['ws_owner']) OR owner_id = public.current_app_user_id()"
    member_admin = "public.has_workspace_role(workspace_id, ARRAY['ws_owner'])"
    op.execute(
        "CREATE POLICY workspace_read ON public.workspaces FOR SELECT USING (public.has_workspace_role(id))"
    )
    op.execute(
        "CREATE POLICY workspace_create ON public.workspaces FOR INSERT WITH CHECK (owner_id = public.current_app_user_id())"
    )
    op.execute(
        f"CREATE POLICY workspace_update ON public.workspaces FOR UPDATE USING ({workspace_owner}) WITH CHECK ({workspace_owner})"
    )
    op.execute(
        f"CREATE POLICY workspace_delete ON public.workspaces FOR DELETE USING ({workspace_owner})"
    )
    op.execute(
        "CREATE POLICY member_read ON public.workspace_members FOR SELECT USING (public.has_workspace_role(workspace_id))"
    )
    op.execute(
        f"CREATE POLICY member_create ON public.workspace_members FOR INSERT WITH CHECK (public.is_workspace_creator(workspace_id) OR {member_admin})"
    )
    op.execute(
        f"CREATE POLICY member_update ON public.workspace_members FOR UPDATE USING ({member_admin}) WITH CHECK ({member_admin})"
    )
    op.execute(
        f"CREATE POLICY member_delete ON public.workspace_members FOR DELETE USING ({member_admin})"
    )


def upgrade() -> None:
    initial_schema_v1.upgrade()
    op.create_table(
        "workspaces",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("ws_type", sa.String(length=32), nullable=False),
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["public.users.id"],
            name=op.f("fk_workspaces_owner_id_users"),
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_workspaces")),
        schema="public",
    )
    op.create_index(
        op.f("ix_workspaces_owner_id"),
        "workspaces",
        ["owner_id"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "workspace_members",
        sa.Column("workspace_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("ws_role", sa.String(length=32), nullable=False),
        sa.Column(
            "joined_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["public.users.id"],
            name=op.f("fk_workspace_members_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id"],
            ["public.workspaces.id"],
            name=op.f("fk_workspace_members_workspace_id_workspaces"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint(
            "workspace_id", "user_id", name=op.f("pk_workspace_members")
        ),
        schema="public",
    )
    enable_workspace_rls()


def downgrade() -> None:
    op.drop_table("workspace_members", schema="public")
    op.drop_table("workspaces", schema="public")
    op.execute("DROP FUNCTION public.is_workspace_creator(uuid)")
    op.execute("DROP FUNCTION public.has_workspace_role(uuid, text[])")
    op.execute("DROP FUNCTION public.current_app_user_id()")
    initial_schema_v1.downgrade()
