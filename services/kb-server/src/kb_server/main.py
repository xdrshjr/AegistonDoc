from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from importlib.metadata import version

import httpx
from fastapi import FastAPI
from redis.asyncio import Redis
from shared_py import (
    HealthResponse,
    KbSettings,
    ObservabilityMiddleware,
    configure_observability,
    create_object_storage,
    get_kb_settings,
)
from shared_py.ai_hub import ModelHub
from shared_py.auth import (
    AuthError,
    admin_router,
    auth_error_response,
    auth_router,
    bootstrap_admin,
)
from shared_py.auth.schemas import KbRole
from shared_py.db.error_sink import database_lifespan
from shared_py.model_slot_routes import model_slot_router
from shared_py.model_slots import KbSlotType
from shared_py.observability.middleware import traced_server_error
from shared_py.storage_routes import local_storage_router

from .crawl_routes import crawl_router
from .eval_routes import eval_router
from .retrieval_routes import retrieval_routers
from .review_routes import review_router
from .service_keys import service_key_router
from .task_dispatcher import CeleryTaskDispatcher


def create_app(settings: KbSettings | None = None) -> FastAPI:
    config = settings or get_kb_settings()
    service = config.service_name
    service_version = version(service)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.tracer = configure_observability(config)
        async with database_lifespan(config.database_url, service) as db:
            app.state.db = db
            async with Redis.from_url(config.redis_url) as cache:
                app.state.redis = cache
                await bootstrap_admin(app)
                async with httpx.AsyncClient() as upstream:
                    app.state.storage = create_object_storage(
                        config, http_client=upstream
                    )
                    app.state.model_hub = ModelHub(
                        config, db.session_factory, cache, upstream
                    )
                    dispatcher = CeleryTaskDispatcher(config)
                    app.state.task_dispatcher = dispatcher
                    try:
                        yield
                    finally:
                        dispatcher.app.close()

    app = FastAPI(title=service, version=service_version, lifespan=lifespan)
    app.add_exception_handler(500, traced_server_error)
    app.state.settings = config
    app.state.admin_role = "kb_admin"
    app.state.spaces = None
    app.add_exception_handler(AuthError, auth_error_response)
    app.include_router(model_slot_router(KbSlotType, collab=False))
    app.include_router(auth_router(KbRole, False))
    app.include_router(local_storage_router())
    app.include_router(admin_router(KbRole, app.state.admin_role, False))
    app.include_router(service_key_router())
    app.include_router(crawl_router())
    app.include_router(review_router())
    app.include_router(eval_router())
    for router in retrieval_routers():
        app.include_router(router)
    app.add_middleware(ObservabilityMiddleware, settings=config)

    @app.get(
        "/api/v1/healthz", operation_id="getHealth", summary="Check service health"
    )
    async def healthz() -> HealthResponse:
        return HealthResponse(service=service, version=service_version)

    return app


app = create_app()
