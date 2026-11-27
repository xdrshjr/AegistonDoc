from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import fields
from typing import Any

from pydantic_core import to_jsonable_python
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from shared_py.observability.errors import (
    ErrorLogEntry,
    ErrorLogSink,
    default_error_log_sink,
)

from .models import SystemErrorLog
from .session import DatabaseManager


def create_db_error_log_sink(
    session_factory: async_sessionmaker[AsyncSession],
) -> ErrorLogSink:
    async def persist(entry: ErrorLogEntry) -> None:
        values: dict[str, Any] = {
            field.name: getattr(entry, field.name) for field in fields(entry)
        }
        values["context"] = to_jsonable_python(
            entry.context, fallback=str, inf_nan_mode="null", bytes_mode="base64"
        )
        async with session_factory.begin() as session:
            session.add(SystemErrorLog(**values))

    return persist


@asynccontextmanager
async def database_lifespan(
    database_url: str, service: str
) -> AsyncGenerator[DatabaseManager]:
    db = DatabaseManager(database_url)
    try:
        async with default_error_log_sink(
            service, create_db_error_log_sink(db.session_factory)
        ):
            yield db
    finally:
        await db.dispose()
