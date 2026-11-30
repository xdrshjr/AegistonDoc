import os
import sys

from celery import Celery
from kombu import Queue
from shared_py import get_kb_settings


def create_celery_app(*, platform: str | None = None) -> Celery:
    settings = get_kb_settings()
    app = Celery(
        "kb_workers",
        broker=os.getenv("CELERY_BROKER_URL", settings.celery_broker_url),
        backend=os.getenv("CELERY_RESULT_BACKEND", settings.celery_result_backend),
    )
    app.conf.update(
        task_serializer="json",
        result_serializer="json",
        accept_content=["json"],
        timezone="UTC",
        enable_utc=True,
        task_acks_late=True,
        task_queues=tuple(
            Queue(name, exchange=name, routing_key=name)
            for name in ("celery", "kb.crawl", "kb.parse")
        ),
        task_routes={
            "kb_workers.crawl.*": {"queue": "kb.crawl"},
            "kb_workers.parse.*": {"queue": "kb.parse"},
        },
        imports=("kb_workers.tasks",),
        beat_schedule={
            "kb-dispatch-due-sources": {
                "task": "kb_workers.crawl.dispatch_due_sources",
                "schedule": 60.0,
            }
        },
    )
    if (sys.platform if platform is None else platform) == "win32":
        app.conf.worker_pool = "solo"
    return app


celery_app = create_celery_app()
