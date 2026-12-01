import asyncio
import os
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from collab_server.main import create_app
from collab_server.memory import MemoryService
from collab_server.models import WorkspaceMember
from collab_server.streaming import StreamEventBroker
from collab_server.workspaces import create_space
from fastapi import FastAPI
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import access_token
from shared_py.config import CollabSettings, get_collab_settings
from shared_py.db.models import User
from shared_py.db.session import DatabaseManager, rls_session_scope
from sqlalchemy.engine import URL, make_url


async def execute_ddl(url: URL, *statements: str) -> None:
    try:
        connection = await asyncpg.connect(
            url.set(drivername="postgresql").render_as_string(hide_password=False),
            timeout=3,
        )
    except (OSError, TimeoutError):
        if os.getenv("CI") == "true":
            pytest.skip("PostgreSQL is unavailable")
        raise
    try:
        for statement in statements:
            await connection.execute(statement)
    finally:
        await connection.close()


@pytest.fixture(scope="module")
def collab_db_settings() -> Iterator[CollabSettings]:
    settings = get_collab_settings()
    migration = make_url(settings.migration_database_url)
    runtime = make_url(settings.database_url)
    assert runtime.username == "app_user" and runtime.host == migration.host
    database = f"collab_phase3b_test_{uuid4().hex}"
    maintenance = migration.set(database="postgres")
    asyncio.run(execute_ddl(maintenance, f"CREATE DATABASE {database}"))
    try:
        migration_url = migration.set(database=database)
        asyncio.run(
            execute_ddl(
                migration_url,
                "CREATE EXTENSION pgroonga",
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user",
            )
        )
        config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
        migration_dsn = migration_url.render_as_string(hide_password=False)
        config.set_main_option("sqlalchemy.url", migration_dsn.replace("%", "%%"))
        command.upgrade(config, "head")
        yield settings.model_copy(
            update={
                "collab_database_url": runtime.set(database=database).render_as_string(
                    hide_password=False
                ),
                "collab_migration_database_url": migration_dsn,
                "bootstrap_admin_username": "",
                "bootstrap_admin_password": "",
                "phoenix_enabled": False,
            }
        )
        command.downgrade(config, "036e9d77cd37")
        command.upgrade(config, "head")
    finally:
        asyncio.run(execute_ddl(maintenance, f"DROP DATABASE {database}"))


@dataclass(frozen=True)
class WorkspaceFixture:
    db: DatabaseManager
    owner: User
    editor: User
    viewer: User
    team: UUID
    private: UUID


@pytest_asyncio.fixture
async def workspace(
    collab_db_settings: CollabSettings,
) -> AsyncIterator[WorkspaceFixture]:
    db = DatabaseManager(collab_db_settings.database_url)
    try:
        async with db.session_factory.begin() as session:
            owner, editor, viewer = [
                User(
                    id=uuid4(),
                    username=uuid4().hex,
                    display_name=role,
                    sys_role="researcher",
                    status="active",
                    must_change_password=False,
                    password_hash="unused",
                )
                for role in ("owner", "editor", "viewer")
            ]
            session.add_all([owner, editor, viewer])
        async with rls_session_scope(db.session_factory, owner.id) as session:
            team = (await create_space(session, owner, "Team", "team"))["id"]
            private = (await create_space(session, owner, "Private", "personal"))["id"]
            assert isinstance(team, UUID) and isinstance(private, UUID)
            session.add_all(
                [
                    WorkspaceMember(
                        workspace_id=team, user_id=editor.id, ws_role="ws_editor"
                    ),
                    WorkspaceMember(
                        workspace_id=team, user_id=viewer.id, ws_role="ws_viewer"
                    ),
                ]
            )
        yield WorkspaceFixture(db, owner, editor, viewer, team, private)
    finally:
        await db.dispose()


@dataclass(frozen=True)
class InfrastructureAPI:
    app: FastAPI
    client: httpx.AsyncClient
    broker: StreamEventBroker
    memory: MemoryService
    settings: CollabSettings
    workspace: WorkspaceFixture

    def headers(self, user: User, ws_id: UUID | None = None) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {access_token(self.settings, user)}",
            "X-Workspace-ID": str(ws_id or self.workspace.team),
        }

    def principal(
        self, user: User, role: str, ws_id: UUID | None = None
    ) -> PrincipalContext:
        return PrincipalContext(
            user.id, user.username, user.sys_role, ws_id or self.workspace.team, role
        )


@pytest_asyncio.fixture
async def infrastructure_api(
    collab_db_settings: CollabSettings,
    workspace: WorkspaceFixture,
    tmp_path: Path,
) -> AsyncIterator[InfrastructureAPI]:
    config = collab_db_settings.model_copy(
        update={
            "log_dir": tmp_path / "logs",
            "local_storage_dir": tmp_path / "objects",
            "stream_heartbeat_ms": 100,
        }
    )
    app = create_app(config)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        try:
            yield InfrastructureAPI(
                app,
                client,
                app.state.stream_broker,
                app.state.memory,
                config,
                workspace,
            )
        finally:
            for workspace_id in (workspace.team, workspace.private):
                keys = [
                    key
                    async for key in app.state.redis.scan_iter(
                        match=f"collab:stream:{workspace_id}:*"
                    )
                ]
                if keys:
                    await app.state.redis.delete(*keys)
