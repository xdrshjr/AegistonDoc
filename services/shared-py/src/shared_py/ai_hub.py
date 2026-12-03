import asyncio
import base64
import hashlib
from collections.abc import Callable, Sequence
from os import getenv
from threading import Lock
from typing import Any, cast
from uuid import UUID

import httpx
from cryptography.fernet import Fernet
from fastapi import HTTPException
from langchain.chat_models import init_chat_model
from langchain_core.embeddings import Embeddings
from langchain_core.language_models import BaseChatModel
from langchain_openai import OpenAIEmbeddings
from openai import OpenAI
from pydantic import SecretStr
from redis.asyncio import Redis
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from .config import ServiceSettings
from .db.models import AiModelSlot, AuditLog
from .model_slots import DEFAULT_EMBEDDING_BATCH_SIZE, RerankItem, StoredSlot
from .model_transport import SlotTransport, SyncSlotTransport
from .observability.tracing import get_current_trace_id


class _DeferredSyncResource:
    """Expose the OpenAI SDK resource without building a sync client on async calls."""

    def __init__(self, resolve: Callable[[], Any]):
        self._resolve = resolve

    def __getattr__(self, name: str) -> Any:
        return getattr(self._resolve(), name)


class GlobalChatModelError(HTTPException):
    def __init__(self, status_code: int, code: str, detail: str):
        super().__init__(status_code, detail)
        self.code = code


class ModelHub:
    def __init__(
        self,
        settings: ServiceSettings,
        sessions: async_sessionmaker[AsyncSession],
        redis: Redis,
        upstream: httpx.AsyncClient,
    ):
        self.settings = settings
        self.sessions = sessions
        self.redis = redis
        self.upstream = upstream
        self.cipher = Fernet(
            base64.urlsafe_b64encode(
                hashlib.sha256(settings.jwt_secret_key.encode()).digest()
            )
        )

    def encrypt(self, secret: SecretStr) -> str | None:
        value = secret.get_secret_value()
        return self.cipher.encrypt(value.encode()).decode() if value else None

    def cache_key(self, slot_key: str):
        return f"model_slot:{self.settings.service_name}:{slot_key}"

    async def lock_slot(self, session, slot_key):
        # Serialize cache fills with updates, including the first insert for a key.
        await session.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": self.cache_key(slot_key)},
        )

    async def slot(self, slot_key: str, *types: str) -> StoredSlot:
        key = self.cache_key(slot_key)
        cached = await self.redis.get(key)
        if cached:
            slot = StoredSlot.model_validate_json(cached)
        else:
            async with self.sessions.begin() as session:
                await self.lock_slot(session, slot_key)
                row = await session.scalar(
                    select(AiModelSlot).where(AiModelSlot.slot_key == slot_key)
                )
                if row is None:
                    raise HTTPException(404, "Model slot is not configured")
                slot = StoredSlot.model_validate(row)
                await self.redis.set(key, slot.model_dump_json(), ex=60)
        if not slot.enabled:
            raise HTTPException(409, "Model slot is disabled")
        if types and slot.slot_type not in types:
            raise HTTPException(409, "Model slot has an incompatible type")
        return slot

    async def _global_chat_slot(self) -> StoredSlot:
        # Read the selection and configuration together so committed changes are
        # visible on the next run, including changes to which slot is active.
        async with self.sessions() as session:
            row = await session.scalar(
                select(AiModelSlot)
                .where(AiModelSlot.slot_type.in_(("chat", "vl")))
                .order_by(
                    AiModelSlot.enabled.desc(),
                    AiModelSlot.updated_at.desc(),
                    AiModelSlot.slot_key,
                )
                .limit(1)
            )
            if row is None:
                raise GlobalChatModelError(
                    404, "MODEL_NOT_CONFIGURED", "No global chat model is configured"
                )
            if not row.enabled:
                raise GlobalChatModelError(
                    409, "MODEL_DISABLED", "All configured chat models are disabled"
                )
            return StoredSlot.model_validate(row)

    def _base_url(self, slot: StoredSlot) -> str:
        url = slot.base_url or (
            self.settings.dashscope_base_url
            if slot.provider == "dashscope"
            else self.settings.openai_compatible_base_url
        )
        if not url:
            raise HTTPException(409, "Model slot requires a base URL")
        return url.rstrip("/")

    def endpoint(self, slot: StoredSlot) -> tuple[str, str]:
        url = self._base_url(slot)
        key = (
            self.cipher.decrypt(slot.api_key_encrypted.encode()).decode()
            if slot.api_key_encrypted
            else (
                self.settings.dashscope_api_key
                if slot.provider == "dashscope"
                else self.settings.openai_compatible_api_key
            )
        )
        return url, key

    def transport(
        self, slot: StoredSlot, actor: UUID | None, workspace: UUID | None = None
    ):
        async def record(usage, latency, status, error_summary: str | None = None):
            prompt = usage.get("prompt_tokens", usage.get("input_tokens", 0))
            completion = usage.get("completion_tokens", usage.get("output_tokens", 0))
            details = {
                "slot_key": slot.slot_key,
                "model_name": slot.model_name,
                "provider": slot.provider,
                "latency_ms": latency,
                "status": status,
                "prompt_tokens": prompt,
                "completion_tokens": completion,
                "total_tokens": usage.get("total_tokens", prompt + completion),
            }
            if error_summary is not None:
                details["error_summary"] = error_summary
            async with self.sessions.begin() as session:
                session.add(
                    AuditLog(
                        actor_type="user" if actor else "system",
                        actor_user_id=actor,
                        workspace_id=workspace,
                        trace_id=get_current_trace_id(),
                        action="model.rerank"
                        if slot.slot_type == "rerank"
                        else "model.invoke",
                        resource_type="ai_model_slot",
                        resource_id=slot.slot_key,
                        details=details,
                    )
                )

        return SlotTransport(
            self.upstream,
            self.redis,
            f"model_limit:{self.settings.service_name}:{slot.slot_key}",
            slot,
            record,
        )

    def client_options(
        self, slot: StoredSlot, actor: UUID | None, workspace: UUID | None = None
    ) -> dict[str, Any]:
        url, key = self.endpoint(slot)
        key = key or "local"
        transport = self.transport(slot, actor, workspace)
        # SlotTransport bounds the full response or headers, then SSE line reads.
        timeout = httpx.Timeout(slot.timeout_seconds, read=None)
        loop = asyncio.get_running_loop()
        lock = Lock()
        sync_client: OpenAI | None = None
        organization = getenv("OPENAI_ORG_ID") or getenv("OPENAI_ORGANIZATION")

        def get_sync_client() -> OpenAI:
            nonlocal sync_client
            with lock:
                if sync_client is None:
                    sync_client = OpenAI(
                        base_url=url,
                        api_key=key,
                        organization=organization,
                        max_retries=0,
                        # The SDK also accepts a legacy HTTPX client at runtime.
                        http_client=cast(
                            Any,
                            httpx.Client(
                                transport=SyncSlotTransport(transport, loop),
                                timeout=timeout,
                            ),
                        ),
                    )
                return sync_client

        options = {
            "model": slot.model_name,
            "base_url": url,
            "api_key": SecretStr(key),
            "timeout": timeout,
            "max_retries": 0,
            "http_async_client": httpx.AsyncClient(
                transport=transport, timeout=timeout
            ),
        }
        if slot.slot_type == "embedding":
            options["client"] = _DeferredSyncResource(
                lambda: get_sync_client().embeddings
            )
        else:
            options["root_client"] = _DeferredSyncResource(get_sync_client)
            options["client"] = _DeferredSyncResource(
                lambda: get_sync_client().chat.completions
            )
        return options

    async def get_chat_model(
        self,
        slot_key: str | None = None,
        *,
        thinking: bool | None = None,
        actor_user_id: UUID | None = None,
        workspace_id: UUID | None = None,
    ) -> BaseChatModel:
        slot = (
            await self._global_chat_slot()
            if slot_key is None
            else await self.slot(slot_key, "chat", "vl")
        )
        body = dict(slot.extra_config.get("extra_body", {}))
        if thinking is None:
            thinking = slot.extra_config.get("enable_thinking")
        if thinking is not None:
            if slot.provider == "dashscope":
                body["enable_thinking"] = thinking
            elif slot.provider == "vllm":
                body["chat_template_kwargs"] = {
                    **body.get("chat_template_kwargs", {}),
                    "enable_thinking": thinking,
                }
        return init_chat_model(
            model_provider="openai",
            extra_body=body,
            stream_usage=True,
            # The transport owns idle timeouts, including SSE keepalive lines.
            stream_chunk_timeout=None,
            **self.client_options(slot, actor_user_id, workspace_id),
        )

    async def get_embeddings(
        self,
        slot_key: str = "embedding",
        *,
        actor_user_id: UUID | None = None,
    ) -> Embeddings:
        embeddings, _ = await self.resolve_embeddings(
            slot_key, actor_user_id=actor_user_id
        )
        return embeddings

    @staticmethod
    def embedding_batch_size(slot: StoredSlot) -> int:
        return slot.extra_config.get("batch_size") or DEFAULT_EMBEDDING_BATCH_SIZE

    def embedding_space_fingerprint(self, slot: StoredSlot) -> dict[str, Any]:
        return {
            "provider": slot.provider,
            "base_url": self._base_url(slot),
            "model_name": slot.model_name,
            "dimensions": slot.extra_config.get("dimensions"),
            "send_dimensions": slot.extra_config.get("send_dimensions", True),
        }

    async def resolve_embeddings(
        self,
        slot_key: str = "embedding",
        *,
        actor_user_id: UUID | None = None,
    ) -> tuple[Embeddings, StoredSlot]:
        slot = await self.slot(slot_key, "embedding")
        send_dimensions = slot.extra_config.get("send_dimensions", True)
        model = OpenAIEmbeddings(
            check_embedding_ctx_length=False,
            chunk_size=self.embedding_batch_size(slot),
            dimensions=slot.extra_config.get("dimensions") if send_dimensions else None,
            **self.client_options(slot, actor_user_id),
        )
        return model, slot

    async def rerank(
        self,
        query: str,
        docs: Sequence[str],
        *,
        top_n: int | None = None,
        slot_key: str = "reranker",
        actor_user_id: UUID | None = None,
    ) -> list[RerankItem]:
        slot = await self.slot(slot_key, "rerank")
        url, key = self.endpoint(slot)
        params = {} if top_n is None else {"top_n": top_n}
        if top_n is not None and top_n < 0:
            raise ValueError("top_n must be non-negative")
        inputs = {"query": query, "documents": list(docs)}
        if slot.provider == "dashscope":
            url += "/reranks"
            body = {"model": slot.model_name, "input": inputs, "parameters": params}
        else:
            url += "/rerank" if url.endswith("/v1") else "/v1/rerank"
            body = {"model": slot.model_name, **inputs, **params}
        async with httpx.AsyncClient(
            transport=self.transport(slot, actor_user_id), timeout=slot.timeout_seconds
        ) as client:
            response = await client.post(
                url,
                json=body,
                headers={"Authorization": f"Bearer {key}"} if key else {},
            )
            response.raise_for_status()
        payload = response.json()
        items = []
        for result in payload.get("output", payload)["results"]:
            index: int = result["index"]
            items.append(
                RerankItem(
                    index=index,
                    relevance_score=result["relevance_score"],
                    document=docs[index],
                )
            )
        return sorted(items, key=lambda item: item.relevance_score, reverse=True)[
            :top_n
        ]
