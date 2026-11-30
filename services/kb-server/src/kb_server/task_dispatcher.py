import asyncio
from typing import Protocol
from uuid import UUID

from celery import Celery
from shared_py.config import KbSettings


class TaskDispatcher(Protocol):
    async def enqueue_parse(self, document_id: UUID) -> str: ...

    async def enqueue_crawl(self, run_id: UUID) -> str: ...


class CeleryTaskDispatcher:
    async def enqueue_parse(self, document_id: UUID) -> str:
        task = await asyncio.to_thread(
            self.app.send_task,
            "kb_workers.parse.run_document",
            kwargs={"document_id": str(document_id)},
            queue="kb.parse",
        )
        return task.id

    def __init__(self, config: KbSettings):
        self.app = Celery(
            broker=config.celery_broker_url, backend=config.celery_result_backend
        )

    async def enqueue_crawl(self, run_id: UUID) -> str:
        task = await asyncio.to_thread(
            self.app.send_task,
            "kb_workers.crawl.run_source",
            kwargs={"run_id": str(run_id)},
            queue="kb.crawl",
        )
        return task.id
