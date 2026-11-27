from collections.abc import AsyncGenerator, AsyncIterator, Callable
from contextlib import asynccontextmanager
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from starlette.requests import Request


class DatabaseManager:
    def __init__(self, database_url: str) -> None:
        self.engine = create_async_engine(database_url, pool_pre_ping=True)
        self.session_factory = async_sessionmaker(self.engine, expire_on_commit=False)

    async def dispose(self) -> None:
        await self.engine.dispose()


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async with request.app.state.db.session_factory.begin() as session:
        yield session


async def bind_rls_user(session: AsyncSession, user_id: UUID | str) -> None:
    await session.execute(
        text("SELECT set_config('app.current_user_id', :uid, true)"),
        {"uid": str(UUID(str(user_id)))},
    )


@asynccontextmanager
async def rls_session_scope(
    session_factory: async_sessionmaker[AsyncSession], user_id: UUID | str
) -> AsyncGenerator[AsyncSession]:
    async with session_factory.begin() as session:
        await bind_rls_user(session, user_id)
        yield session


def get_rls_session(
    authenticated_user_id: Callable[[Request], UUID | str],
) -> Callable[[Request], AsyncIterator[AsyncSession]]:
    """Build a FastAPI dependency using the service's authenticated request identity."""

    async def dependency(request: Request) -> AsyncIterator[AsyncSession]:
        async with rls_session_scope(
            request.app.state.db.session_factory, authenticated_user_id(request)
        ) as session:
            yield session

    return dependency
