import os
import sys

from celery import Celery
from shared_py import get_kb_settings


def create_celery_app(*, platform: str | None = None) -> Celery:
    settings = get_kb_settings()
    app = Celery(
        "kb_workers",
        broker=os.getenv("CELERY_BROKER_URL", settings.celery_broker_url),
        backend=os.getenv("CELERY_RESULT_BACKEND", settings.celery_result_backend),
    )
    if (sys.platform if platform is None else platform) == "win32":
        app.conf.worker_pool = "solo"
    return app


celery_app = create_celery_app()
