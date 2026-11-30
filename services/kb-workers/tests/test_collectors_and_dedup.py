import asyncio
import hashlib
import io
import zipfile
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import httpx
import pytest
from kb_server.cron import is_cron_due, validate_cron_expr
from kb_server.dedup import (
    compute_metadata_fingerprint,
    compute_minhash,
    compute_sha256,
    is_near_duplicate,
    jaccard_similarity,
)
from kb_server.ingestion import extract_upload_candidates
from kb_workers.collectors import CollectorConfig, CrawlRateLimiter, get_collector
from shared_py.auth.security import AuthError


def test_dedup():
    assert compute_sha256(b"kb") == hashlib.sha256(b"kb").hexdigest()
    fp = compute_metadata_fingerprint
    assert fp("a", "https://doi.org/10.1/ABC", None, "") == fp(
        "b", "10.1/abc", "id", ""
    )
    assert fp("a", None, "id", "") == fp("b", None, "id", "https://example.org")
    assert fp(" A  B ", None, None, "https://EXAMPLE.org/") == fp(
        "a b", None, None, "https://example.org"
    )
    text = "Adaptive AD9361 signal processing improves SNR using quadrature phase estimation. 宽带信号处理系统结合自适应滤波和频谱估计提高接收机灵敏度以及动态范围。"
    sig = compute_minhash(text)
    near = compute_minhash(text + " 实验")
    assert len(sig) == 64 and sig == compute_minhash(text.swapcase())
    assert is_near_duplicate(sig, near) and jaccard_similarity(sig, near) > 0.85
    assert (
        jaccard_similarity(sig, compute_minhash("botany petal morphology 植物种子萌发"))
        < 0.3
    )
    assert compute_minhash("") == [] and not is_near_duplicate([], [])


@pytest.mark.parametrize(
    "expr",
    [
        "* * * *",
        "60 * * * *",
        "* 24 * * *",
        "* * 0 * *",
        "* * * 13 *",
        "* * * * 8",
        "*/0 * * * *",
        "3-1 * * * *",
        "1,,3 * * * *",
    ],
)
def test_invalid_cron(expr):
    with pytest.raises(ValueError):
        validate_cron_expr(expr)


def test_cron_due():
    now = datetime(2026, 11, 29, 4, 10, 59, tzinfo=UTC)
    expr = validate_cron_expr("0-20/5,30 4 * */2 0,7")
    assert is_cron_due(expr, now, None)
    assert not is_cron_due(expr, now, now.replace(second=0))
    assert is_cron_due(expr, now, now - timedelta(minutes=1))
    assert not is_cron_due(expr, now + timedelta(minutes=1), None)
    assert is_cron_due("10 4 1 * 7", now, None)


@pytest.mark.parametrize(
    "kind,body,expected",
    [
        (
            "openalex",
            {
                "results": [
                    {
                        "id": "OA",
                        "title": "Paper",
                        "abstract_inverted_index": {"two": [1], "one": [0, 2]},
                        "authorships": [{"author": {"display_name": "Ada"}}],
                        "publication_year": 2024,
                        "primary_location": {"source": {"display_name": "Journal"}},
                        "open_access": {"oa_url": "https://example.org/pdf"},
                    }
                ]
            },
            "one two one",
        ),
        (
            "arxiv",
            '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>arxiv:1</id><title>Paper</title><summary>Atom</summary><author><name>Ada</name></author><published>2024-01-02</published><link type="application/pdf" href="https://example.org/pdf"/></entry></feed>',
            "Atom",
        ),
        (
            "crossref",
            {
                "message": {
                    "items": [
                        {
                            "DOI": "10.1/2",
                            "title": ["Paper"],
                            "author": [{"given": "Ada"}],
                            "published": {"date-parts": [[2024]]},
                            "container-title": ["Journal"],
                            "URL": "https://example.org/pdf",
                            "abstract": "Crossref",
                        }
                    ]
                }
            },
            "Crossref",
        ),
        (
            "aminer",
            {
                "data": [
                    {
                        "id": "AM",
                        "title": "Paper",
                        "authors": [{"name": "Ada"}],
                        "year": 2024,
                        "url": "https://example.org/pdf",
                        "abstract": "AMiner",
                    }
                ]
            },
            "AMiner",
        ),
    ],
)
async def test_metadata_collectors(kind, body, expected):
    def respond(request):
        if kind in {"crossref", "openalex"}:
            assert request.url.path == "/works"
        if kind == "crossref":
            assert "kb@example.org" in request.headers["user-agent"]
        if kind == "openalex":
            assert request.url.params["mailto"] == "kb@example.org"
        if kind == "aminer":
            assert request.headers["authorization"] == "Bearer test-key"
        return (
            httpx.Response(200, text=body)
            if isinstance(body, str)
            else httpx.Response(200, json=body)
        )

    config = CollectorConfig(
        "test",
        config={"query": "signal", "mailto": "kb@example.org", "api_key": "test-key"},
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        (item,) = await get_collector(kind)(config, client).collect()
    assert (
        item.title,
        item.abstract,
        item.authors,
        item.published_year,
        item.source_url,
    ) == ("Paper", expected, ["Ada"], 2024, "https://example.org/pdf")


async def test_crawlee_robots_and_ssrf():
    paths = []

    def respond(request):
        path = request.url.path
        paths.append(path)
        if path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /blocked")
        assert path == "/ok"
        return httpx.Response(
            200,
            text='<title>Example</title><meta name="citation_author" content="Ada"><p>Summary</p>',
        )

    origin = "https://8.8.8.8"
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        collector = get_collector("crawlee")(
            CollectorConfig(
                "test",
                config={
                    "seed_urls": [origin + "/ok", origin + "/blocked"],
                    "allowed_domains": ["8.8.8.8"],
                },
            ),
            client,
        )
        (item,) = await collector.collect()
        assert (
            item.authors == ["Ada"]
            and item.abstract == "Summary"
            and item.title == "Example"
        )
        assert (
            item.provenance["robots_allowed"] and collector.stats["robots_blocked"] == 1
        )
        for seed in ["http://127.0.0.1", "file:///missing", "http://169.254.1.1"]:
            with pytest.raises(ValueError):
                await get_collector("crawlee")(
                    CollectorConfig("test", base_url=seed), client
                ).collect()
    assert paths == ["/robots.txt", "/ok", "/robots.txt"]


async def test_token_bucket_waits():
    limiter = CrawlRateLimiter()
    await limiter.acquire("a", 1)
    with patch(
        "kb_workers.collectors.asyncio.sleep", side_effect=asyncio.CancelledError
    ) as sleep:
        with pytest.raises(asyncio.CancelledError):
            await limiter.acquire("a", 1)
        assert 59 < sleep.call_args.args[0] <= 60
    await limiter.acquire("b", 1)


@pytest.mark.parametrize(
    "limits", [{"max_files": 1}, {"max_file_bytes": 3}, {"max_total_bytes": 6}]
)
def test_zip_limits(limits):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("a.txt", "1234")
        z.writestr("b.txt", "5678")
    with pytest.raises(AuthError) as error:
        extract_upload_candidates([("items.zip", "", archive.getvalue())], **limits)
    assert error.value.status_code == 413
