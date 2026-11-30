import asyncio
import ipaddress
import socket
import time
from dataclasses import dataclass, field
from html.parser import HTMLParser
from importlib.util import find_spec
from pathlib import PurePosixPath
from typing import Any
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

import httpx
from kb_server.ingestion import FILE_LIMIT, IngestCandidate
from kb_server.m2m_auth import consume_token_bucket
from redis.asyncio import Redis


@dataclass
class CollectorConfig:
    source_id: str
    base_url: str = ""
    rate_limit_rpm: int = 30
    config: dict[str, Any] = field(default_factory=dict)


class CrawlRateLimiter:
    def __init__(self, redis: Redis | None = None):
        self.redis = redis
        self.buckets: dict[str, tuple[float, float]] = {}

    async def acquire(self, source_id: str, rpm: int):
        if rpm < 1:
            raise ValueError("Rate limit must be positive")
        while True:
            if self.redis is not None:
                result = await consume_token_bucket(
                    self.redis, f"kb:ratelimit:source:{source_id}", rpm
                )
                if result.allowed:
                    return
                wait = result.retry_after_ms / 1000
            else:
                now = time.monotonic()
                tokens, updated = self.buckets.get(source_id, (rpm, now))
                tokens = min(rpm, tokens + (now - updated) * rpm / 60)
                if tokens >= 1:
                    self.buckets[source_id] = (tokens - 1, now)
                    return
                wait = (1 - tokens) * 60 / rpm
            await asyncio.sleep(wait)


class Collector:
    def __init__(
        self,
        config: CollectorConfig,
        http_client: httpx.AsyncClient | None = None,
        limiter: CrawlRateLimiter | None = None,
    ):
        self.source = config
        self.options = config.config
        self.client = http_client
        self.limiter = limiter or CrawlRateLimiter()
        self.stats = {"robots_blocked": 0}

    @property
    def limit(self):
        return min(1000, max(1, int(self.options.get("max_results", 25))))

    async def collect(self) -> list[IngestCandidate]:
        if self.client is not None:
            return await self.fetch(self.client)
        async with httpx.AsyncClient(trust_env=False) as client:
            return await self.fetch(client)

    async def fetch(self, client: httpx.AsyncClient) -> list[IngestCandidate]:
        raise NotImplementedError

    async def request(
        self, client, url, *, params=None, headers=None, extensions=None, robots=False
    ):
        await self.limiter.acquire(self.source.source_id, self.source.rate_limit_rpm)
        async with client.stream(
            "GET",
            url,
            params=params,
            headers=headers,
            extensions=extensions,
            follow_redirects=False,
        ) as response:
            if not robots:
                response.raise_for_status()
            data = bytearray()
            async for chunk in response.aiter_bytes(65536):
                data.extend(chunk)
                if len(data) > FILE_LIMIT:
                    raise ValueError("Collector response exceeds byte limit")
            return httpx.Response(
                response.status_code,
                content=bytes(data),
                request=response.request,
                headers={"content-type": response.headers.get("content-type", "")},
            )

    def candidate(self, collector, **values):
        return IngestCandidate(
            **values, provenance={"collector": collector, "ingest_method": "crawl"}
        )


class OpenAlexCollector(Collector):
    async def fetch(self, client):
        params = {"per_page": min(100, self.limit)}
        if query := self.options.get("query"):
            params["search"] = query
        if mail := self.options.get("mailto"):
            params["mailto"] = mail
        url = (self.source.base_url or "https://api.openalex.org").rstrip(
            "/"
        ) + "/works"
        rows = (await self.request(client, url, params=params)).json()["results"]
        result = []
        for row in rows[: self.limit]:
            location = row.get("primary_location") or {}
            positions = sorted(
                (pos, word)
                for word, indexes in (row.get("abstract_inverted_index") or {}).items()
                for pos in indexes
            )
            result.append(
                self.candidate(
                    "openalex",
                    title=row.get("title") or row["display_name"],
                    authors=[
                        a["author"]["display_name"] for a in row.get("authorships", [])
                    ],
                    doi=row.get("doi"),
                    external_id=row.get("id"),
                    published_year=row.get("publication_year"),
                    venue=(location.get("source") or {}).get("display_name") or "",
                    abstract=" ".join(word for _, word in positions),
                    source_url=(row.get("open_access") or {}).get("oa_url")
                    or location.get("landing_page_url")
                    or row.get("id", ""),
                )
            )
        return result


class ArxivCollector(Collector):
    async def fetch(self, client):
        response = await self.request(
            client,
            self.source.base_url or "https://export.arxiv.org/api/query",
            params={
                "search_query": self.options.get(
                    "search_query", self.options.get("query", "all:signal")
                ),
                "max_results": self.limit,
            },
        )
        root = ElementTree.fromstring(response.content)
        ns = "{http://www.w3.org/2005/Atom}"
        result = []
        for entry in root.findall(ns + "entry")[: self.limit]:
            published = entry.findtext(ns + "published") or ""
            ident = entry.findtext(ns + "id") or ""
            pdf = next(
                (
                    link.get("href")
                    for link in entry.findall(ns + "link")
                    if link.get("type") == "application/pdf"
                    or link.get("title") == "pdf"
                ),
                None,
            )
            result.append(
                self.candidate(
                    "arxiv",
                    title=" ".join((entry.findtext(ns + "title") or "").split()),
                    abstract=entry.findtext(ns + "summary") or "",
                    authors=[
                        a.text for a in entry.findall(f"{ns}author/{ns}name") if a.text
                    ],
                    published_year=int(published[:4]) if published else None,
                    external_id=ident,
                    source_url=pdf or ident,
                    venue="arXiv",
                )
            )
        return result


class CrossrefCollector(Collector):
    async def fetch(self, client):
        url = (self.source.base_url or "https://api.crossref.org").rstrip(
            "/"
        ) + "/works"
        mail = self.options.get("mailto", "")
        response = await self.request(
            client,
            url,
            params={"query": self.options.get("query", ""), "rows": self.limit},
            headers={"User-Agent": f"AegistonDoc/1.0 (mailto:{mail})"},
        )
        result = []
        for row in response.json()["message"]["items"][: self.limit]:
            date = (
                row.get("published")
                or row.get("published-print")
                or row.get("published-online")
                or row.get("issued")
                or {}
            )
            result.append(
                self.candidate(
                    "crossref",
                    title=row["title"][0],
                    doi=row.get("DOI"),
                    source_url=row.get("URL", ""),
                    venue=(row.get("container-title") or [""])[0],
                    published_year=date.get("date-parts", [[None]])[0][0],
                    authors=[
                        " ".join(filter(None, (a.get("given"), a.get("family"))))
                        or a.get("name", "")
                        for a in row.get("author", [])
                    ],
                    abstract=row.get("abstract", ""),
                )
            )
        return result


class AMinerCollector(Collector):
    async def fetch(self, client):
        token = self.options.get("api_key")
        response = await self.request(
            client,
            self.source.base_url or "https://api.aminer.cn/api/search/pub",
            params={"query": self.options.get("query", ""), "size": self.limit},
            headers={"Authorization": f"Bearer {token}"} if token else {},
        )
        body = response.json()
        rows = (
            body
            if isinstance(body, list)
            else body.get("data", body.get("results", []))
        )
        if isinstance(rows, dict):
            rows = rows.get("items", rows.get("results", []))
        result = []
        for row in rows[: self.limit]:
            venue = row.get("venue") or ""
            url = row.get("url") or ""
            result.append(
                self.candidate(
                    "aminer",
                    title=row["title"],
                    authors=[
                        a["name"] if isinstance(a, dict) else a
                        for a in row.get("authors", [])
                    ],
                    venue=venue.get("raw", "") if isinstance(venue, dict) else venue,
                    published_year=row.get("year"),
                    doi=row.get("doi"),
                    external_id=row.get("id") or row.get("_id"),
                    abstract=row.get("abstract") or "",
                    source_url=url[0] if isinstance(url, list) else url,
                )
            )
        return result


class CitationParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta: dict[str, list[str]] = {}
        self.title: list[str] = []
        self.text: list[str] = []
        self.tag = ""

    def handle_starttag(self, tag, attrs):
        self.tag = tag
        fields = dict(attrs)
        if tag == "meta" and fields.get("content"):
            self.meta.setdefault(fields.get("name", "").lower(), []).append(
                fields["content"]
            )

    def handle_endtag(self, tag):
        if self.tag == tag:
            self.tag = ""

    def handle_data(self, data):
        if self.tag == "title":
            self.title.append(data)
        elif self.tag not in {"script", "style"} and data.strip():
            self.text.append(data.strip())


class CrawleeCollector(Collector):
    async def _target(self, url: httpx.URL) -> httpx.URL:
        if url.scheme not in {"http", "https"} or not url.host or url.userinfo:
            raise ValueError("Expected an HTTP(S) seed with a host")
        allowed = self.options.get("allowed_domains", [])
        if allowed and url.host.lower() not in {domain.lower() for domain in allowed}:
            raise ValueError("Seed domain is not allowed")
        try:
            addresses = [ipaddress.ip_address(url.host)]
        except ValueError:
            records = await asyncio.get_running_loop().getaddrinfo(
                url.host,
                url.port or (443 if url.scheme == "https" else 80),
                type=socket.SOCK_STREAM,
            )
            addresses = [ipaddress.ip_address(str(record[4][0])) for record in records]
        if not addresses or any(
            not addr.is_global or addr.is_multicast or addr.is_reserved
            for addr in addresses
        ):
            raise ValueError("Seed resolves to a non-public address")
        return url.copy_with(host=str(addresses[0]))

    async def _pinned(self, client, original, target, user_agent, *, robots=False):
        # Connect to the validated address while retaining the original HTTP host and TLS name.
        response = await self.request(
            client,
            target,
            headers={
                "Host": original.netloc.decode(),
                "User-Agent": user_agent,
                "Connection": "close",
            },
            extensions={"sni_hostname": original.host},
            robots=robots,
        )
        if robots and response.status_code in {404, 410}:
            return b"", ""
        if robots and not response.is_success:
            return b"User-agent: *\nDisallow: /", ""
        return response.content, response.headers.get("content-type", "")

    async def fetch(self, client):
        result = []
        user_agent = self.options.get("user_agent", "AegistonDoc/1.0")
        seeds = self.options.get("seed_urls", [self.source.base_url])
        self.stats["crawlee_available"] = find_spec("crawlee") is not None
        for seed in seeds[: self.limit]:
            url = httpx.URL(seed)
            target = await self._target(url)
            robots, _ = await self._pinned(
                client,
                url,
                target.copy_with(path="/robots.txt", query=None, fragment=None),
                user_agent,
                robots=True,
            )
            parser = RobotFileParser()
            parser.parse(robots.decode("utf-8-sig", errors="replace").splitlines())
            if not parser.can_fetch(user_agent, str(url)):
                self.stats["robots_blocked"] += 1
                continue
            body, ct = await self._pinned(client, url, target, user_agent)
            if body.startswith(b"%PDF-"):
                path = PurePosixPath(url.path)
                item = self.candidate(
                    "crawlee",
                    title=path.stem or "document",
                    file_name=path.name or "document.pdf",
                    mime_type="application/pdf",
                    raw_bytes=body,
                    source_url=str(url),
                )
            else:
                if "pdf" in ct or url.path.lower().endswith(".pdf"):
                    raise ValueError("Invalid PDF header")
                html = CitationParser()
                html.feed(body.decode("utf-8", errors="replace"))
                meta = html.meta
                date = meta.get("citation_publication_date", [""])[0]
                item = self.candidate(
                    "crawlee",
                    title=meta.get(
                        "citation_title", [" ".join(html.title) or url.path]
                    )[0],
                    authors=meta.get("citation_author", []),
                    doi=meta.get("citation_doi", [None])[0],
                    published_year=int(date[:4]) if date[:4].isdigit() else None,
                    venue=meta.get("citation_journal_title", [""])[0],
                    abstract=meta.get(
                        "citation_abstract",
                        meta.get("description", [" ".join(html.text)]),
                    )[0],
                    source_url=str(url),
                )
            item.provenance["robots_allowed"] = True
            result.append(item)
        return result


def get_collector(source_type: str) -> type[Collector]:
    collectors = {
        "openalex": OpenAlexCollector,
        "arxiv": ArxivCollector,
        "crossref": CrossrefCollector,
        "aminer": AMinerCollector,
        "crawlee": CrawleeCollector,
    }
    if source_type not in collectors:
        raise ValueError(f"No remote collector for {source_type}")
    return collectors[source_type]
