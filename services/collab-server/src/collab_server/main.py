from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from importlib.metadata import version

import httpx
from fastapi import FastAPI
from redis.asyncio import ConnectionPool, Redis
from shared_py import (
    CollabSettings,
    HealthResponse,
    ObservabilityMiddleware,
    configure_observability,
    create_object_storage,
    get_collab_settings,
)
from shared_py.ai_hub import ModelHub
from shared_py.auth import (
    AuthError,
    admin_router,
    auth_error_response,
    auth_router,
    bootstrap_admin,
)
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.schemas import CollabRole
from shared_py.db.error_sink import database_lifespan
from shared_py.model_slot_routes import model_slot_router
from shared_py.model_slots import CollabSlotType
from shared_py.observability.middleware import traced_server_error
from shared_py.storage import StorageError
from shared_py.storage_routes import local_storage_router

from . import (
    data_tables,
    documents,
    kb_connection,
    library,
    memory,
    runs,
    threads,
    workspaces,
)
from .agents.runtime import AgentRuntime, ModelResolver
from .kb_client import KBClient
from .sandbox import SandboxExecutor
from .sidecar_client import SidecarClient
from .streaming import StreamEventBroker


def create_app(
    settings: CollabSettings | None = None,
    *,
    model_resolver: ModelResolver | None = None,
) -> FastAPI:
    config = settings or get_collab_settings()
    service = config.service_name
    service_version = version(service)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.tracer = configure_observability(config)
        async with database_lifespan(config.database_url, service) as db:
            app.state.db = db
            blocking_pool = ConnectionPool.from_url(config.redis_url)
            # Apply these after parsing the URL so cache options cannot shorten XREAD.
            blocking_pool.connection_kwargs.update(
                socket_timeout=config.stream_heartbeat_ms / 1000 + 15.0,
                socket_connect_timeout=5,
            )
            async with (
                Redis.from_url(config.redis_url) as cache,
                Redis.from_pool(blocking_pool) as blocking_cache,
            ):
                app.state.redis = cache
                await bootstrap_admin(app)
                async with httpx.AsyncClient() as upstream:
                    app.state.storage = create_object_storage(
                        config, http_client=upstream
                    )
                    app.state.sidecar_client = SidecarClient(
                        upstream,
                        config.docx_sidecar_base_url,
                        config.internal_sidecar_secret,
                    )
                    app.state.model_hub = ModelHub(
                        config, db.session_factory, cache, upstream
                    )
                    app.state.stream_broker = StreamEventBroker(
                        cache,
                        db.session_factory,
                        blocking_cache=blocking_cache,
                        max_len=config.stream_max_len,
                        ttl_seconds=config.stream_ttl_seconds,
                        heartbeat_ms=config.stream_heartbeat_ms,
                    )
                    app.state.memory = memory.MemoryService(
                        config.database_url, db.session_factory
                    )
                    app.state.sandbox = SandboxExecutor(
                        backend=config.sandbox_backend,
                        production=config.app_env == "prod",
                        timeout=config.sandbox_timeout_seconds,
                        max_output_bytes=config.sandbox_max_output_bytes,
                    )
                    app.state.kb_connections = kb_connection.KBConnectionStore(
                        config, app.state.model_hub
                    )
                    app.state.kb_client = KBClient(
                        upstream, connections=app.state.kb_connections
                    )

                    async def resolve_model(
                        actor: PrincipalContext, thinking: bool | None
                    ):
                        hub: ModelHub = app.state.model_hub
                        return await hub.get_chat_model(
                            thinking=thinking,
                            actor_user_id=actor.user_id,
                            workspace_id=actor.workspace_id,
                        )

                    runtime = AgentRuntime(
                        app.state.memory,
                        app.state.stream_broker,
                        model_resolver or resolve_model,
                    )
                    app.state.agent_runtime = runtime
                    async with app.state.memory.lifespan():
                        try:
                            yield
                        finally:
                            await runtime.close()

    app = FastAPI(title=service, version=service_version, lifespan=lifespan)
    app.add_exception_handler(500, traced_server_error)
    app.state.settings = config
    app.state.admin_role = "sys_admin"
    app.state.spaces = workspaces
    app.add_exception_handler(AuthError, auth_error_response)
    app.add_exception_handler(StorageError, documents.storage_error_response)
    app.include_router(model_slot_router(CollabSlotType, collab=True))
    app.include_router(auth_router(CollabRole, True))
    app.include_router(admin_router(CollabRole, app.state.admin_role, True))
    app.include_router(workspaces.router)
    app.include_router(documents.router)
    app.include_router(data_tables.router)
    app.include_router(threads.router)
    app.include_router(runs.router)
    app.include_router(memory.router)
    app.include_router(kb_connection.router)
    app.include_router(library.router)
    app.include_router(local_storage_router())
    app.add_middleware(ObservabilityMiddleware, settings=config)

    @app.get(
        "/api/v1/healthz", operation_id="getHealth", summary="Check service health"
    )
    async def healthz() -> HealthResponse:
        return HealthResponse(service=service, version=service_version)

    return app


app = create_app()
