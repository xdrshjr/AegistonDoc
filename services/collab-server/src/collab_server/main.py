from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from importlib.metadata import version

from fastapi import FastAPI
from shared_py import (
    CollabSettings,
    HealthResponse,
    ObservabilityMiddleware,
    configure_observability,
    get_collab_settings,
)
from shared_py.db.error_sink import database_lifespan
from shared_py.observability.middleware import traced_server_error


def create_app(settings: CollabSettings | None = None) -> FastAPI:
    config = settings or get_collab_settings()
    service = config.service_name
    service_version = version(service)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.tracer = configure_observability(config)
        async with database_lifespan(config.database_url, service) as db:
            app.state.db = db
            yield

    app = FastAPI(title=service, version=service_version, lifespan=lifespan)
    app.add_exception_handler(500, traced_server_error)
    app.state.settings = config
    app.add_middleware(ObservabilityMiddleware, settings=config)

    @app.get(
        "/api/v1/healthz", operation_id="getHealth", summary="Check service health"
    )
    async def healthz() -> HealthResponse:
        return HealthResponse(service=service, version=service_version)

    return app


app = create_app()
