import base64
import hashlib
from collections.abc import Sequence
from typing import Any
from uuid import UUID

import httpx
from cryptography.fernet import Fernet
from fastapi import HTTPException
from langchain.chat_models import init_chat_model
from langchain_core.embeddings import Embeddings
from langchain_core.language_models import BaseChatModel
from langchain_openai import OpenAIEmbeddings
from pydantic import SecretStr
from redis.asyncio import Redis
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from .config import ServiceSettings
from .db.models import AiModelSlot, AuditLog
from .model_slots import RerankItem, StoredSlot
from .model_transport import SlotTransport, SyncSlotTransport
from .observability.tracing import get_current_trace_id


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

    def endpoint(self, slot):
        dashscope = slot.provider == "dashscope"
        url = slot.base_url or (
            self.settings.dashscope_base_url
            if dashscope
            else self.settings.openai_compatible_base_url
        )
        if not url:
            raise HTTPException(409, "Model slot requires a base URL")
        key = (
            self.cipher.decrypt(slot.api_key_encrypted.encode()).decode()
            if slot.api_key_encrypted
            else (
                self.settings.dashscope_api_key
                if dashscope
                else self.settings.openai_compatible_api_key
            )
        )
        return url.rstrip("/"), key

    def transport(
        self, slot: StoredSlot, actor: UUID | None, workspace: UUID | None = None
    ):
        async def record(usage, latency, status):
            prompt = usage.get("prompt_tokens", usage.get("input_tokens", 0))
            completion = usage.get("completion_tokens", usage.get("output_tokens", 0))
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
                        details={
                            "slot_key": slot.slot_key,
                            "model_name": slot.model_name,
                            "provider": slot.provider,
                            "latency_ms": latency,
                            "status": status,
                            "prompt_tokens": prompt,
                            "completion_tokens": completion,
                            "total_tokens": usage.get(
                                "total_tokens", prompt + completion
                            ),
                        },
                    )
                )

        return SlotTransport(
            self.upstream,
            self.redis,
            f"model_limit:{self.settings.service_name}:{slot.slot_key}",
            slot,
            record,
        )

    def client_options(self, slot, actor, workspace=None) -> dict[str, Any]:
        url, key = self.endpoint(slot)
        transport = self.transport(slot, actor, workspace)
        return {
            "model": slot.model_name,
            "base_url": url,
            "api_key": SecretStr(key or "local"),
            "timeout": slot.timeout_seconds,
            "max_retries": 0,
            "http_async_client": httpx.AsyncClient(transport=transport),
            "http_client": httpx.Client(transport=SyncSlotTransport(transport)),
        }

    async def get_chat_model(
        self,
        slot_key: str,
        *,
        thinking: bool | None = None,
        actor_user_id: UUID | None = None,
        workspace_id: UUID | None = None,
    ) -> BaseChatModel:
        slot = await self.slot(slot_key, "chat", "vl")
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
            **self.client_options(slot, actor_user_id, workspace_id),
        )

    async def get_embeddings(
        self,
        slot_key: str = "embedding",
        *,
        actor_user_id: UUID | None = None,
    ) -> Embeddings:
        slot = await self.slot(slot_key, "embedding")
        return OpenAIEmbeddings(
            check_embedding_ctx_length=False,
            dimensions=slot.extra_config.get("dimensions"),
            **self.client_options(slot, actor_user_id),
        )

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
