"""Common configuration for the two independent Alembic histories."""

import asyncio
from collections.abc import Sequence

from alembic import context
from sqlalchemy import Connection, MetaData, pool
from sqlalchemy.ext.asyncio import create_async_engine


def run_migrations(url: str, metadata: Sequence[MetaData]) -> None:
    def configure(connection: Connection | None = None) -> None:
        context.configure(
            connection=connection,
            url=url,
            target_metadata=metadata,
            version_table_schema="public",
            include_schemas=True,
            include_name=lambda name, kind, parents: (
                kind != "schema" or name == "public"
            ),
            include_object=lambda obj, name, kind, reflected, compare_to: (
                getattr(getattr(obj, "table", obj), "schema", None) in (None, "public")
            ),
            literal_binds=connection is None,
        )
        with context.begin_transaction():
            context.run_migrations()

    async def online() -> None:
        # Keep public outside search_path so reflected FK targets retain their schema.
        engine = create_async_engine(
            url,
            poolclass=pool.NullPool,
            connect_args={"server_settings": {"search_path": "pg_catalog"}},
        )
        try:
            async with engine.connect() as connection:
                await connection.run_sync(configure)
        finally:
            await engine.dispose()

    if context.is_offline_mode():
        configure()
    else:
        asyncio.run(online())
