import asyncio
import os
import socket
from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from shared_py.config import get_collab_settings, get_kb_settings
from sqlalchemy.engine import make_url


def require_local_port(port: int):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            pass
    except OSError:
        if os.getenv("CI") == "true":
            pytest.skip(f"Local port {port} unavailable in CI")
        raise


async def execute_sql(url, *statements):
    connection = await asyncpg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False)
    )
    try:
        for statement in statements:
            await connection.execute(statement)
    finally:
        await connection.close()


@pytest.fixture(scope="module")
def integration_databases():
    require_local_port(5432)
    with ExitStack() as cleanup, pytest.MonkeyPatch.context() as env:
        for service, settings in (
            ("collab", get_collab_settings()),
            ("kb", get_kb_settings()),
        ):
            migration = make_url(settings.migration_database_url)
            runtime = make_url(settings.database_url)
            assert runtime.username == "app_user"
            assert all(
                url.host == "127.0.0.1" and url.port == 5432
                for url in (migration, runtime)
            )
            name = f"{service}_test_{uuid4().hex}"
            maintenance = migration.set(database="postgres")
            asyncio.run(execute_sql(maintenance, f"CREATE DATABASE {name}"))
            cleanup.callback(
                lambda url=maintenance, db=name: asyncio.run(
                    execute_sql(url, f"DROP DATABASE {db}")
                )
            )
            migration = migration.set(database=name)
            statements = [
                "CREATE EXTENSION pgroonga",
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user",
            ]
            if service == "kb":
                statements += [
                    "CREATE EXTENSION vector",
                    "CREATE EXTENSION age",
                    "GRANT USAGE ON SCHEMA ag_catalog TO app_user",
                ]
            asyncio.run(execute_sql(migration, *statements))
            env.setenv(
                service.upper() + "_DATABASE_URL",
                runtime.set(database=name).render_as_string(hide_password=False),
            )
            env.setenv(
                service.upper() + "_MIGRATION_DATABASE_URL",
                migration.render_as_string(hide_password=False),
            )
            config = Config(
                Path(__file__).resolve().parents[2] / f"{service}-server/alembic.ini"
            )
            config.set_main_option(
                "sqlalchemy.url",
                migration.render_as_string(hide_password=False).replace("%", "%%"),
            )
            command.upgrade(config, "head")
        get_collab_settings.cache_clear()
        get_kb_settings.cache_clear()
        try:
            yield
        finally:
            get_collab_settings.cache_clear()
            get_kb_settings.cache_clear()


@pytest.fixture
def local_redis():
    require_local_port(6379)
