import asyncio
import os
import socket
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from shared_py.config import get_kb_settings
from sqlalchemy.engine import make_url


async def admin_sql(url, sql):
    conn = await asyncpg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False)
    )
    try:
        return await conn.fetch(sql)
    finally:
        await conn.close()


@pytest.fixture(scope="module")
def kb_database():
    try:
        with socket.create_connection(("127.0.0.1", 5432), timeout=2):
            pass
    except OSError:
        if os.getenv("CI") == "true":
            pytest.skip("Local port 5432 unavailable in CI")
        raise
    settings = get_kb_settings()
    migration = make_url(settings.migration_database_url)
    runtime = make_url(settings.database_url)
    assert all(
        url.host == "127.0.0.1" and url.port == 5432 for url in (migration, runtime)
    )
    assert migration.username == "postgres" and runtime.username == "app_user"
    name = f"kb_test_{uuid4().hex}"
    maintenance = migration.set(database="postgres")
    migration = migration.set(database=name)
    asyncio.run(admin_sql(maintenance, f"CREATE DATABASE {name}"))
    try:
        for sql in (
            "CREATE EXTENSION pgroonga",
            "CREATE EXTENSION vector",
            "CREATE EXTENSION age",
            "GRANT USAGE ON SCHEMA ag_catalog TO app_user",
            "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user",
        ):
            asyncio.run(admin_sql(migration, sql))
        config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
        config.set_main_option(
            "sqlalchemy.url",
            migration.render_as_string(hide_password=False).replace("%", "%%"),
        )
        command.upgrade(config, "head")
        yield (
            config,
            migration,
            runtime.set(database=name).render_as_string(hide_password=False),
        )
    finally:
        asyncio.run(admin_sql(maintenance, f"DROP DATABASE {name}"))


@pytest.fixture
def migration_rows(kb_database):
    def rows(sql):
        return [r[0] for r in asyncio.run(admin_sql(kb_database[1], sql))]

    return rows
