import socket
from contextlib import asynccontextmanager
from io import StringIO
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from collab_server.models import CollabBase
from shared_py.db.models import shared_metadata
from shared_py.db.session import rls_session_scope
from shared_py.export_openapi import build_openapi_documents

SERVICES = Path(__file__).resolve().parents[2]
SHARED = {
    "users",
    "auth_identities",
    "refresh_tokens",
    "invite_codes",
    "audit_logs",
    "system_error_logs",
    "ai_model_slots",
}
COLLAB = {
    "workspaces",
    "workspace_members",
    "documents",
    "chat_threads",
    "project_memories",
    "data_tables",
    "kb_connections",
}


def test_app_factories_and_export_are_offline(monkeypatch: pytest.MonkeyPatch) -> None:
    def unexpected_io(*args, **kwargs):
        pytest.fail("App construction and OpenAPI export must be offline")

    monkeypatch.setattr(socket, "getaddrinfo", unexpected_io)
    monkeypatch.setattr(socket.socket, "connect", unexpected_io)
    monkeypatch.setattr("shared_py.db.session.create_async_engine", unexpected_io)
    assert set(build_openapi_documents()) == {"collab", "kb"}


def test_schema_metadata() -> None:
    for metadata, names in [(shared_metadata, SHARED), (CollabBase.metadata, COLLAB)]:
        assert set(metadata.tables) == {f"public.{name}" for name in names}
        assert all(table.schema == "public" for table in metadata.tables.values())


@pytest.mark.parametrize("service", ["collab", "kb"])
def test_offline_migration(service: str) -> None:
    sql = StringIO()
    config = Config(SERVICES / f"{service}-server/alembic.ini", output_buffer=sql)
    config.set_main_option(
        "sqlalchemy.url", "postgresql+asyncpg://offline.invalid/test"
    )
    command.upgrade(config, "head", sql=True)
    ddl = sql.getvalue()
    for table in SHARED | {"alembic_version"}:
        assert f"CREATE TABLE public.{table} (" in ddl
    for table in COLLAB - {"data_tables"}:
        assert (f"CREATE TABLE public.{table} (" in ddl) == (service == "collab")
    create = "CREATE TABLE public.datasets ("
    rename = "ALTER TABLE public.datasets RENAME TO data_tables;"
    if service == "collab":
        assert create in ddl
        assert rename in ddl.partition(create)[2]
    else:
        assert create not in ddl
        assert rename not in ddl
    assert "CREATE TABLE public.data_tables (" not in ddl
    assert "USING pgroonga" in ddl


async def test_rls_transaction_binding() -> None:
    session = AsyncMock()
    uid = uuid4()
    factory = MagicMock()

    @asynccontextmanager
    async def transaction():
        yield session

    factory.begin.side_effect = transaction
    async with rls_session_scope(factory, uid) as bound:
        assert bound is session
        statement, params = session.execute.await_args.args
        assert str(statement) == "SELECT set_config('app.current_user_id', :uid, true)"
        assert params == {"uid": str(uid)}
    factory.begin.assert_called_once_with()
