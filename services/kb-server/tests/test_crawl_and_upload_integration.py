import asyncio
import io
import zipfile
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import httpx
import pytest
from kb_server.ingestion import IngestCandidate, ingest_candidates
from kb_server.main import create_app
from kb_server.models import KbCrawlRun, KbDocument
from kb_workers.collectors import CrawlRateLimiter
from kb_workers.tasks import dispatch_due_sources_async, execute_crawl_run
from shared_py.auth.security import access_token
from shared_py.config import KbSettings
from shared_py.db.models import User
from sqlalchemy import select

BASE = "/api/v1/kb"


class Dispatcher:
    def __init__(self):
        self.ids = []

    async def enqueue_crawl(self, run_id):
        self.ids.append(run_id)
        return str(uuid4())


@pytest.fixture
async def service(kb_database, tmp_path):
    settings = KbSettings(
        kb_database_url=kb_database[2],
        local_storage_dir=tmp_path / ".storage",
        log_dir=tmp_path,
        phoenix_enabled=False,
        bootstrap_admin_username="",
        bootstrap_admin_password="",
    )
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        app.state.task_dispatcher = Dispatcher()
        roles = {}
        async with app.state.db.session_factory.begin() as session:
            for role in ("kb_admin", "kb_editor", "kb_viewer"):
                user = User(
                    username=uuid4().hex,
                    display_name=role,
                    sys_role=role,
                    password_hash="unused",
                    must_change_password=False,
                )
                session.add(user)
                await session.flush()
                roles[role] = {
                    "Authorization": "Bearer " + access_token(settings, user)
                }
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://kb"
        ) as client:
            yield app, client, roles


async def test_concurrent_ingest_and_savepoint_recovery(service):
    app, _, _ = service
    sessions = app.state.db.session_factory
    storage = app.state.storage
    item = IngestCandidate(
        title="Parallel acquisition",
        raw_bytes=b"concurrent",
        file_name="shared.md",
        mime_type="text/markdown",
    )

    async def ingest_once():
        async with sessions.begin() as session:
            return await ingest_candidates(session, storage, [item])

    results = await asyncio.gather(ingest_once(), ingest_once())
    assert sorted(
        (result.ingested_count, result.deduped_count) for result in results
    ) == [(0, 1), (1, 0)]
    async with sessions.begin() as session:
        result = await ingest_candidates(
            session,
            storage,
            [
                IngestCandidate(title="oversized title " * 40),
                IngestCandidate(title="Millimeter wave calibration"),
            ],
        )
        assert (
            result.fetched_count == 2
            and result.failed_count == result.ingested_count == 1
        )
        assert len(result.errors) == 1


async def test_redis_source_bucket(service):
    app, _, _ = service
    ident = str(uuid4())
    bucket = "kb:ratelimit:source:" + ident
    cache = app.state.redis
    try:
        await CrawlRateLimiter(cache).acquire(ident, 1)
        assert int(await cache.hget(bucket, "balance")) == 0
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.1):
                await CrawlRateLimiter(cache).acquire(ident, 1)
    finally:
        await cache.delete(bucket)


async def test_role_matrix(service):
    _app, client, roles = service
    ident = uuid4()
    for role in ["kb_editor", "kb_viewer"]:
        for method, path, body in [
            ("GET", "/sources", None),
            ("POST", "/sources", {"source_type": "openalex", "name": "blocked"}),
            ("PATCH", f"/sources/{ident}", {"enabled": False}),
            ("DELETE", f"/sources/{ident}", None),
            ("POST", f"/sources/{ident}/trigger", None),
            ("GET", "/crawl-runs", None),
            ("POST", f"/crawl-runs/{ident}/retry", None),
        ]:
            response = await client.request(
                method, BASE + path, headers=roles[role], json=body
            )
            assert (
                response.status_code == 403 and response.json()["code"] == "FORBIDDEN"
            )
    response = await client.post(
        BASE + "/documents/upload",
        files={"files": ("x.md", b"hello")},
        headers=roles["kb_viewer"],
    )
    assert response.status_code == 403 and response.json()["code"] == "FORBIDDEN"


def zipped(files):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files:
            archive.writestr(name, data)
    return buffer.getvalue()


async def test_upload_and_download(service):
    _app, client, roles = service
    pdf = b"%PDF-1.4\nexample fixture\n%%EOF"
    body = b"Adaptive AD9361 signal processing improves signal reception in quadrature phase estimators across multiple radio bandwidths."

    async def upload(name, data, role="kb_editor"):
        return await client.post(
            BASE + "/documents/upload",
            headers=roles[role],
            files={"files": (name, data)},
            data={"venue": "Test journal", "published_year": "2024"},
        )

    response = await upload(
        "papers.zip",
        zipped(
            [
                ("folder/radio.pdf", pdf),
                ("paper.md", body),
                ("__MACOSX/hidden.txt", b"skip"),
            ]
        ),
    )
    assert response.status_code == 201, response.text
    result = response.json()
    assert (
        result["ingested_count"] == 2
        and result["run"]["trigger_type"] == "upload"
        and result["run"]["status"] == "succeeded"
    )
    doc = result["documents"][0]
    assert (
        doc["parse_status"] == doc["review_status"] == "pending"
        and doc["provenance"]["archive"] == "papers.zip"
    )
    for role in roles:
        response = await client.get(
            BASE + "/documents",
            headers=roles[role],
            params={
                "q": "radio",
                "parse_status": "pending",
                "review_status": "pending",
                "doc_type": "paper",
            },
        )
        assert (
            response.status_code == 200
            and response.json()["items"][0]["id"] == doc["id"]
        )
        response = await client.get(
            BASE + f"/documents/{doc['id']}/download-url", headers=roles[role]
        )
        assert response.status_code == 200, response.text
        download = await client.get(response.json()["url"])
        assert download.status_code == 200 and download.content == pdf
    assert (await upload("again.pdf", pdf, "kb_admin")).json()["deduped_count"] == 1
    assert (await upload("variant.txt", body + b"  \n!")).json()["deduped_count"] == 1
    for name, expected in [
        ("../evil.pdf", 400),
        ("/absolute.pdf", 400),
        (r"..\bad.pdf", 400),
        ("other.bin", 422),
    ]:
        assert (await upload("bad.zip", zipped([(name, pdf)]))).status_code == expected
    assert (await upload("invalid.pdf", b"text")).status_code == 400


async def test_source_lifecycle_and_schedule(service):
    app, client, roles = service
    admin = roles["kb_admin"]
    name = uuid4().hex
    payload = {"name": name, "source_type": "openalex", "cron_expr": "* * * * *"}
    path = BASE + "/sources"
    assert (
        await client.post(
            path, headers=admin, json={**payload, "cron_expr": "61 * * * *"}
        )
    ).status_code == 422
    response = await client.post(path, headers=admin, json=payload)
    assert response.status_code == 201, response.text
    source_id = response.json()["id"]
    assert (await client.post(path, headers=admin, json=payload)).json()[
        "code"
    ] == "KB_SOURCE_NAME_EXISTS"
    assert (await client.get(path, headers=admin)).status_code == 200
    source = path + "/" + source_id
    assert (
        await client.patch(source, headers=admin, json={"rate_limit_rpm": 500})
    ).json()["rate_limit_rpm"] == 500
    response = await client.post(source + "/trigger", headers=admin)
    assert response.status_code == 202, response.text
    pending = response.json()
    run_id = UUID(pending["id"])
    dispatcher = app.state.task_dispatcher
    assert (
        dispatcher.ids == [run_id]
        and pending["celery_task_id"]
        and pending["status"] == "pending"
    )
    rows = [
        {"title": "AD9361 receiver study", "doi": "10.1/adc"},
        {"title": "Acoustic sensor networks", "doi": "10.1/audio"},
    ]
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, json={"results": rows + rows[:1]})
        )
    ) as upstream:
        summary = await execute_crawl_run(
            run_id,
            settings=app.state.settings,
            http_client=upstream,
            storage=app.state.storage,
            redis=app.state.redis,
        )
    assert summary == {
        "run_id": str(run_id),
        "status": "succeeded",
        "fetched_count": 3,
        "ingested_count": 2,
        "deduped_count": 1,
        "failed_count": 0,
    }
    docs = (
        await client.get(BASE + "/documents", headers=admin, params={"q": "AD9361"})
    ).json()
    assert docs["total"] == 1
    doc = docs["items"][0]
    assert (
        await client.get(BASE + f"/documents/{doc['id']}/download-url", headers=admin)
    ).json()["code"] == "KB_DOCUMENT_FILE_MISSING"
    runs = BASE + "/crawl-runs"
    record = (
        await client.get(
            runs, headers=admin, params={"source_id": source_id, "status": "succeeded"}
        )
    ).json()["items"][0]
    assert (
        record["id"] == str(run_id)
        and record["finished_at"]
        and record["deduped_count"] == 1
    )
    assert (
        await client.post(f"{runs}/{run_id}/retry", headers=admin)
    ).status_code == 409
    now = datetime.now(UTC) + timedelta(minutes=2)

    async def tick(when):
        return await dispatch_due_sources_async(
            settings=app.state.settings, now=when, enqueue=dispatcher.enqueue_crawl
        )

    ticks = await asyncio.gather(tick(now), tick(now))
    (scheduled,) = ticks[0] + ticks[1]
    assert await tick(now + timedelta(minutes=1)) == []
    async with app.state.db.session_factory.begin() as session:
        run = await session.get_one(KbCrawlRun, UUID(scheduled))
        assert run.trigger_type == "scheduled" and run.celery_task_id
        run.status = "failed"
        assert (
            len(
                list(
                    await session.scalars(
                        select(KbDocument).where(KbDocument.crawl_run_id == run_id)
                    )
                )
            )
            == 2
        )
    response = await client.post(f"{runs}/{scheduled}/retry", headers=admin)
    assert (
        response.status_code == 202
        and response.json()["stats"]["retry_of"] == scheduled
    )
    assert dispatcher.ids[-1] == UUID(response.json()["id"])
    assert (await client.delete(source, headers=admin)).status_code == 204
    assert (await client.delete(source, headers=admin)).json()[
        "code"
    ] == "KB_SOURCE_NOT_FOUND"
