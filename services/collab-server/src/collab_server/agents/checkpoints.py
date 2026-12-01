"""Checkpoint adapters for the RLS-scoped Postgres saver and read-only runs."""

from collections.abc import Sequence
from typing import Any, cast
from uuid import UUID, uuid4

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import (
    WRITES_IDX_MAP,
    BaseCheckpointSaver,
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
    get_checkpoint_id,
)
from redis.asyncio import Redis
from shared_py.auth.dependencies import PrincipalContext

from ..memory import MemoryService


def _scope(base: RunnableConfig, config: RunnableConfig) -> RunnableConfig:
    values = config.get("configurable", {})
    return {
        "configurable": {
            **base["configurable"],
            **{key: values[key] for key in ("checkpoint_id",) if key in values},
        }
    }


def _graph_metadata(metadata: CheckpointMetadata) -> CheckpointMetadata:
    return cast(
        CheckpointMetadata,
        {
            key: value
            for key, value in metadata.items()
            if key in {"source", "step", "parents"}
        },
    )


class WorkspaceSaver(BaseCheckpointSaver[str]):
    def __init__(self, memory: MemoryService, actor: PrincipalContext, thread_id: UUID):
        super().__init__()
        self.memory = memory
        self.actor = actor
        self.thread_id = thread_id

    async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        return await self.memory.run_checkpoint(
            self.actor,
            self.thread_id,
            lambda saver, base: saver.get_tuple(_scope(base, config)),
        )

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        return await self.memory.run_checkpoint(
            self.actor,
            self.thread_id,
            lambda saver, base: saver.put(
                _scope(base, config),
                checkpoint,
                _graph_metadata(metadata),
                new_versions,
            ),
            write=True,
        )

    async def aput_writes(
        self,
        config: RunnableConfig,
        writes: Sequence[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        await self.memory.run_checkpoint(
            self.actor,
            self.thread_id,
            lambda saver, base: saver.put_writes(
                _scope(base, config), writes, task_id, task_path
            ),
            write=True,
        )

    def get_next_version(self, current: str | None, channel: None) -> str:
        version = int(str(current).split(".")[0]) if current is not None else 0
        return f"{version + 1:032}.{uuid4().hex}"


class ViewerSaver(BaseCheckpointSaver[int]):
    """Retain a viewer's latest graph state in Redis for the SSE replay window."""

    def __init__(self, cache: Redis, key: str, ttl_seconds: int):
        super().__init__()
        self.cache = cache
        self.key = key
        self.ttl_seconds = ttl_seconds

    def _writes_key(self, checkpoint_id: str) -> str:
        return f"{self.key}:writes:{checkpoint_id}"

    async def aget_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
        raw = await self.cache.get(self.key)
        if raw is None:
            return None
        checkpoint, metadata = cast(
            tuple[Checkpoint, CheckpointMetadata],
            self.serde.loads_typed(("msgpack", cast(bytes, raw))),
        )
        checkpoint_id = checkpoint["id"]
        if (requested := get_checkpoint_id(config)) and requested != checkpoint_id:
            return None
        pending = await self.cache.hvals(self._writes_key(checkpoint_id))
        return CheckpointTuple(
            {
                "configurable": {
                    "thread_id": config["configurable"]["thread_id"],
                    "checkpoint_ns": "",
                    "checkpoint_id": checkpoint_id,
                }
            },
            checkpoint,
            metadata,
            pending_writes=[
                self.serde.loads_typed(("msgpack", cast(bytes, value)))
                for value in pending
            ],
        )

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        _, payload = self.serde.dumps_typed((checkpoint, _graph_metadata(metadata)))
        await self.cache.set(self.key, payload, ex=self.ttl_seconds)
        return {
            "configurable": {
                "thread_id": config["configurable"]["thread_id"],
                "checkpoint_ns": "",
                "checkpoint_id": checkpoint["id"],
            }
        }

    async def aput_writes(
        self,
        config: RunnableConfig,
        writes: Sequence[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        checkpoint_id = get_checkpoint_id(config)
        if not writes or checkpoint_id is None:
            return
        key = self._writes_key(checkpoint_id)
        async with self.cache.pipeline(transaction=True) as pipe:
            for idx, (channel, value) in enumerate(writes):
                _, payload = self.serde.dumps_typed((task_id, channel, value))
                if channel in WRITES_IDX_MAP:
                    pipe.hset(key, f"{task_id}:{WRITES_IDX_MAP[channel]}", payload)
                else:
                    pipe.hsetnx(key, f"{task_id}:{idx}", payload)
            pipe.expire(key, self.ttl_seconds)
            await pipe.execute()
