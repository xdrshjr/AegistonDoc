import os
import socket
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic import command
from alembic.config import Config
from collab_server.models import Workspace, WorkspaceMember
from shared_py.config import get_collab_settings, get_kb_settings
from shared_py.db.error_sink import create_db_error_log_sink
from shared_py.db.models import SystemErrorLog, User
from shared_py.db.session import DatabaseManager, rls_session_scope
from shared_py.observability.errors import ErrorLogEntry
from sqlalchemy import delete, select, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError


@pytest.fixture(scope="module", autouse=True)
def migrate_dev_databases() -> None:
    try:
        with socket.create_connection(("127.0.0.1", 5432), timeout=2):
            pass
    except OSError:
        if os.getenv("CI") == "true":
            pytest.skip("Local PostgreSQL unavailable in CI")
        raise

    for service, settings in [
        ("collab", get_collab_settings()),
        ("kb", get_kb_settings()),
    ]:
        for url in [settings.database_url, settings.migration_database_url]:
            target = make_url(url)
            assert target.host == "127.0.0.1" and target.database == f"{service}_dev"
        config = Config(
            Path(__file__).resolve().parents[2] / f"{service}-server/alembic.ini"
        )
        command.upgrade(config, "head")


@pytest.mark.parametrize("service", ["collab", "kb"])
async def test_schema_and_log_search(service: str) -> None:
    settings = get_collab_settings() if service == "collab" else get_kb_settings()
    db = DatabaseManager(settings.database_url)
    trace_id = uuid4().hex
    entry = ErrorLogEntry(
        settings.service_name,
        "ERROR",
        "integration",
        "模型请求超时",
        trace_id,
        None,
        None,
        "模型诊断堆栈",
        {"request": UUID(trace_id)},
        datetime.now(UTC),
    )
    try:
        await create_db_error_log_sink(db.session_factory)(entry)
        async with db.session_factory.begin() as session:
            assert await session.scalar(text("select current_user")) == "app_user"
            names = {
                "users",
                "auth_identities",
                "refresh_tokens",
                "invite_codes",
                "audit_logs",
                "system_error_logs",
                "ai_model_slots",
                "alembic_version",
            }
            spaces = {"workspaces", "workspace_members"}
            rows = await session.execute(
                text("""
                SELECT schemaname, tablename FROM pg_tables WHERE tablename = ANY(:names)
            """),
                {"names": list(names | spaces)},
            )
            expected = names | spaces if service == "collab" else names
            assert set(rows) == {("public", name) for name in expected}
            if service == "kb":
                assert (
                    await session.scalar(
                        text(
                            "SELECT ag_catalog.agtype_out('1'::ag_catalog.agtype)::text"
                        )
                    )
                    == "1"
                )
            assert (
                await session.scalar(
                    text("""
                SELECT indexdef FROM pg_indexes WHERE schemaname='public'
                AND indexname='ix_system_error_logs_fulltext'
            """)
                )
                == "CREATE INDEX ix_system_error_logs_fulltext ON public.system_error_logs USING pgroonga (message, stack_trace)"
            )
            result = await session.execute(
                text("""
                SELECT context FROM public.system_error_logs
                WHERE trace_id = :trace AND message &@~ '超时' AND stack_trace &@ '诊断'
            """),
                {"trace": trace_id},
            )
            assert result.scalar_one() == {"request": str(UUID(trace_id))}
    finally:
        try:
            async with db.session_factory.begin() as session:
                await session.execute(
                    delete(SystemErrorLog).where(SystemErrorLog.trace_id == trace_id)
                )
        finally:
            await db.dispose()


async def test_workspace_isolation() -> None:
    settings = get_collab_settings()
    db = DatabaseManager(settings.database_url)
    admin = DatabaseManager(settings.migration_database_url)
    a, b, outsider = (uuid4() for _ in range(3))
    personal_a, personal_b, team = (uuid4() for _ in range(3))
    try:
        async with db.session_factory.begin() as session:
            assert await session.scalar(
                text("""
                SELECT rolname = 'app_user' AND NOT rolsuper AND NOT rolbypassrls
                FROM pg_roles WHERE rolname = current_user
            """)
            )
            session.add_all(
                [
                    User(
                        id=uid,
                        username=uid.hex,
                        display_name="Test",
                        sys_role="researcher",
                        password_hash="unused",
                    )
                    for uid in (a, b, outsider)
                ]
            )
        for owner, ws, kind in [
            (a, personal_a, "personal"),
            (b, personal_b, "personal"),
            (a, team, "team"),
        ]:
            async with rls_session_scope(db.session_factory, owner) as session:
                session.add(Workspace(id=ws, owner_id=owner, name=kind, ws_type=kind))
                await session.flush()
                session.add(
                    WorkspaceMember(workspace_id=ws, user_id=owner, ws_role="ws_owner")
                )
                await session.flush()
                if kind == "team":
                    session.add(
                        WorkspaceMember(workspace_id=ws, user_id=b, ws_role="ws_viewer")
                    )

        async with db.session_factory.begin() as session:
            assert not (await session.scalars(select(Workspace.id))).all()
        async with rls_session_scope(db.session_factory, a) as session:
            assert set(await session.scalars(select(Workspace.id))) == {
                personal_a,
                team,
            }
        async with rls_session_scope(db.session_factory, b) as session:
            assert set(await session.scalars(select(Workspace.id))) == {
                personal_b,
                team,
            }
            assert set(
                await session.scalars(
                    select(WorkspaceMember.user_id).where(
                        WorkspaceMember.workspace_id == team
                    )
                )
            ) == {a, b}
            changed = await session.scalars(
                update(Workspace)
                .where(Workspace.id == team)
                .values(name="forbidden")
                .returning(Workspace.id)
            )
            assert not changed.all()
        with pytest.raises(DBAPIError) as denied:
            async with rls_session_scope(db.session_factory, b) as session:
                session.add(
                    WorkspaceMember(
                        workspace_id=team, user_id=outsider, ws_role="ws_viewer"
                    )
                )
        assert getattr(denied.value.orig, "sqlstate", None) == "42501"
    finally:
        try:
            async with admin.session_factory.begin() as session:
                await session.execute(
                    delete(Workspace).where(
                        Workspace.id.in_([personal_a, personal_b, team])
                    )
                )
                await session.execute(delete(User).where(User.id.in_([a, b, outsider])))
        finally:
            await db.dispose()
            await admin.dispose()
