import asyncio
import inspect
from contextlib import AsyncExitStack
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import httpx
from kb_server.cron import is_cron_due
from kb_server.ingestion import ingest_candidates
from kb_server.models import KbCrawlRun, KbSource
from redis.asyncio import Redis
from shared_py import create_object_storage, get_kb_settings
from shared_py.db.session import DatabaseManager
from sqlalchemy import select

from .celery_app import celery_app
from .collectors import CollectorConfig, CrawlRateLimiter, get_collector
from .parse_pipeline import execute_parse_document


def _summary(run):
    return {
        "run_id": str(run.id),
        "status": run.status,
        "fetched_count": run.fetched_count,
        "ingested_count": run.ingested_count,
        "deduped_count": run.deduped_count,
        "failed_count": run.failed_count,
    }


async def execute_crawl_run(
    run_id: UUID,
    *,
    settings,
    http_client=None,
    storage=None,
    redis=None,
    retry_http=False,
) -> dict[str, Any]:
    async with AsyncExitStack() as stack:
        db = DatabaseManager(settings.database_url)
        stack.push_async_callback(db.dispose)
        async with db.session_factory.begin() as session:
            run = await session.get_one(KbCrawlRun, run_id, with_for_update=True)
            if run.status not in {"pending", "running"}:
                return _summary(run)
            run.status = "running"
            run.started_at = run.started_at or datetime.now(UTC)
        async with db.session_factory.begin() as session:
            # Serialize redeliveries, including recovery after a worker loses its connection.
            run = await session.get_one(KbCrawlRun, run_id, with_for_update=True)
            if run.status != "running":
                return _summary(run)
            source = (
                await session.get(KbSource, run.source_id) if run.source_id else None
            )
            try:
                if source is None:
                    raise ValueError("Source no longer exists")
                if redis is None:
                    redis = await stack.enter_async_context(
                        Redis.from_url(settings.redis_url)
                    )
                if http_client is None:
                    http_client = await stack.enter_async_context(
                        httpx.AsyncClient(trust_env=False)
                    )
                if storage is None:
                    storage = create_object_storage(settings, http_client=http_client)
                config = CollectorConfig(
                    str(source.id),
                    source.base_url,
                    source.rate_limit_rpm,
                    source.config,
                )
                collector = get_collector(source.source_type)(
                    config, http_client, CrawlRateLimiter(redis)
                )
                candidates = await collector.collect()
                async with session.begin_nested():
                    result = await ingest_candidates(
                        session,
                        storage,
                        candidates,
                        source_id=source.id,
                        crawl_run_id=run.id,
                    )
                run.stats = {**run.stats, **collector.stats}
                result.finish(run)
            except Exception as exc:
                if retry_http and isinstance(exc, httpx.HTTPError):
                    raise
                run.status = "failed"
                run.error_message = type(exc).__name__
                run.failed_count = 1
                run.finished_at = datetime.now(UTC)
            if source is not None:
                source.last_run_at = datetime.now(UTC)
            return _summary(run)


async def dispatch_due_sources_async(*, settings, now=None, enqueue=None) -> list[str]:
    now = now or datetime.now(UTC)
    db = DatabaseManager(settings.database_url)
    dispatched = []
    try:
        async with db.session_factory() as session:
            ids = list(
                await session.scalars(
                    select(KbSource.id).where(
                        KbSource.enabled, KbSource.cron_expr.is_not(None)
                    )
                )
            )
        for source_id in ids:
            async with db.session_factory.begin() as session:
                source = await session.scalar(
                    select(KbSource)
                    .where(KbSource.id == source_id)
                    .with_for_update(skip_locked=True)
                )
                if (
                    not source
                    or not source.enabled
                    or not source.cron_expr
                    or not is_cron_due(source.cron_expr, now, source.last_run_at)
                ):
                    continue
                busy = await session.scalar(
                    select(KbCrawlRun.id)
                    .where(
                        KbCrawlRun.source_id == source.id,
                        KbCrawlRun.status.in_(["pending", "running"]),
                    )
                    .limit(1)
                )
                if busy:
                    continue
                run = KbCrawlRun(
                    source_id=source.id, trigger_type="scheduled", status="pending"
                )
                session.add(run)
                source.last_run_at = now
                await session.flush()
                run_id = run.id
            try:
                if enqueue is None:
                    task = await asyncio.to_thread(
                        run_source_crawl.delay, run_id=str(run_id)
                    )
                    task_id = task.id
                else:
                    task_id = enqueue(run_id)
                    if inspect.isawaitable(task_id):
                        task_id = await task_id
            except Exception:
                async with db.session_factory.begin() as session:
                    run = await session.get_one(
                        KbCrawlRun, run_id, with_for_update=True
                    )
                    if run.status == "pending":
                        run.status = "failed"
                        run.finished_at = datetime.now(UTC)
                        run.error_message = "Task dispatch failed"
                raise
            async with db.session_factory.begin() as session:
                run = await session.get_one(KbCrawlRun, run_id)
                run.celery_task_id = task_id
            dispatched.append(str(run_id))
        return dispatched
    finally:
        await db.dispose()


@celery_app.task(
    name="kb_workers.crawl.run_source",
    bind=True,
    autoretry_for=(httpx.HTTPError,),
    retry_backoff=True,
    max_retries=3,
)
def run_source_crawl(self, run_id):
    return asyncio.run(
        execute_crawl_run(
            UUID(run_id),
            settings=get_kb_settings(),
            retry_http=self.request.retries < self.max_retries,
        )
    )


@celery_app.task(name="kb_workers.crawl.dispatch_due_sources")
def dispatch_due_sources():
    return asyncio.run(dispatch_due_sources_async(settings=get_kb_settings()))


@celery_app.task(name="kb_workers.parse.run_document", reject_on_worker_lost=True)
def run_document_parse(document_id):
    return asyncio.run(
        execute_parse_document(
            UUID(document_id), settings=get_kb_settings(), pending_only=True
        )
    )
