import io
import re
import zipfile
import zlib
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any
from uuid import UUID

from shared_py.auth.security import AuthError
from shared_py.storage import ObjectStorage
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from .dedup import (
    compute_metadata_fingerprint,
    compute_minhash,
    compute_sha256,
    is_near_duplicate,
)
from .models import KbCrawlRun, KbDocument

FILE_LIMIT = 30 * 1024**2
TOTAL_LIMIT = 100 * 1024**2
TYPES = {".pdf": "application/pdf", ".md": "text/markdown", ".txt": "text/plain"}


@dataclass
class IngestCandidate:
    title: str
    doc_type: str = "paper"
    authors: list[str] = field(default_factory=list)
    venue: str = ""
    published_year: int | None = None
    doi: str | None = None
    external_id: str | None = None
    source_url: str = ""
    abstract: str = ""
    file_name: str = ""
    mime_type: str = ""
    raw_bytes: bytes | None = None
    provenance: dict[str, Any] = field(default_factory=dict)


def extract_upload_candidates(
    uploads: Sequence[tuple[str, str, bytes]],
    *,
    doc_type="paper",
    venue="",
    published_year=None,
    max_files=50,
    max_file_bytes=FILE_LIMIT,
    max_total_bytes=TOTAL_LIMIT,
) -> list[IngestCandidate]:
    entries = total = 0
    result = []

    def count_entries(count):
        nonlocal entries
        entries += count
        if entries > max_files:
            raise AuthError(413, "UPLOAD_TOO_LARGE", "Too many upload entries")

    def check_size(size):
        if size > max_file_bytes or size + total > max_total_bytes:
            raise AuthError(
                413, "UPLOAD_TOO_LARGE", "Uncompressed upload exceeds byte limit"
            )

    def append(name, data, archive=None):
        nonlocal total
        check_size(len(data))
        total += len(data)
        path = PurePosixPath(name)
        ext = path.suffix.lower()
        if ext not in TYPES:
            return
        if ext == ".pdf" and not data.startswith(b"%PDF-"):
            raise AuthError(400, "INVALID_PDF", "Invalid PDF header")
        result.append(
            IngestCandidate(
                title=path.stem,
                doc_type=doc_type,
                venue=venue,
                published_year=published_year,
                file_name=path.name,
                mime_type=TYPES[ext],
                raw_bytes=data,
                abstract=""
                if ext == ".pdf"
                else data.decode("utf-8-sig", errors="replace"),
                provenance={
                    "ingest_method": "batch_upload",
                    "original_filename": name,
                    **({"archive": archive} if archive else {}),
                },
            )
        )

    if len(uploads) > max_files:
        raise AuthError(413, "UPLOAD_TOO_LARGE", "Too many uploaded files")
    for name, _, data in uploads:
        if not name.lower().endswith(".zip"):
            count_entries(1)
            append(PureWindowsPath(name).name, data)
            continue
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                count_entries(len(archive.infolist()))
                for entry in archive.infolist():
                    path = PurePosixPath(entry.filename)
                    if (
                        path.is_absolute()
                        or PureWindowsPath(entry.filename).drive
                        or ".." in path.parts
                        or "\\" in entry.filename
                    ):
                        raise AuthError(
                            400, "INVALID_ZIP_PATH", "Unsafe archive entry path"
                        )
                    if (
                        entry.is_dir()
                        or any(p.startswith(".") or p == "__MACOSX" for p in path.parts)
                        or path.suffix.lower() not in TYPES
                    ):
                        continue
                    check_size(entry.file_size)
                    with archive.open(entry) as stream:
                        limit = min(max_file_bytes, max_total_bytes - total)
                        append(entry.filename, stream.read(limit + 1), name)
        except (
            zipfile.BadZipFile,
            RuntimeError,
            NotImplementedError,
            zlib.error,
            EOFError,
        ) as exc:
            raise AuthError(400, "INVALID_ZIP", "Unreadable ZIP archive") from exc
    if not result:
        raise AuthError(
            422, "NO_SUPPORTED_FILES", "No PDF, Markdown or text files found"
        )
    return result


@dataclass
class IngestResult:
    fetched_count: int = 0
    deduped_count: int = 0
    failed_count: int = 0
    documents: list[KbDocument] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def ingested_count(self):
        return len(self.documents)

    def finish(self, run: KbCrawlRun):
        run.fetched_count = self.fetched_count
        run.deduped_count = self.deduped_count
        run.failed_count = self.failed_count
        run.ingested_count = self.ingested_count
        run.status = "succeeded"
        if self.failed_count:
            run.status = (
                "partial" if self.failed_count < self.fetched_count else "failed"
            )
        run.stats = {**run.stats, "errors": self.errors}
        run.finished_at = datetime.now(UTC)


def _safe_name(name: str) -> str:
    cleaned = re.sub(r"[^\w. -]", "_", PureWindowsPath(name).name).strip(" .")
    cleaned = cleaned.encode()[:240].decode(errors="ignore").rstrip(" .") or "document"
    return "_" + cleaned if PureWindowsPath(cleaned).is_reserved() else cleaned


async def ingest_candidates(
    session: AsyncSession,
    storage: ObjectStorage,
    candidates: Sequence[IngestCandidate],
    *,
    source_id: UUID | None = None,
    crawl_run_id: UUID | None = None,
    uploaded_by_id: UUID | None = None,
    minhash_threshold=0.85,
) -> IngestResult:
    result = IngestResult()
    signatures = list(
        await session.scalars(
            select(KbDocument.minhash_signature).where(
                KbDocument.minhash_signature != []
            )
        )
    )
    for item in candidates:
        result.fetched_count += 1
        digest = ""
        try:
            digest = (
                compute_sha256(item.raw_bytes)
                if item.raw_bytes is not None
                else compute_metadata_fingerprint(
                    item.title, item.doi, item.external_id, item.source_url
                )
            )
            exists = select(KbDocument.id).where(KbDocument.sha256 == digest)
            if await session.scalar(exists):
                result.deduped_count += 1
                continue
            signature = compute_minhash(item.abstract or item.title)
            if signature and any(
                is_near_duplicate(signature, other, minhash_threshold)
                for other in signatures
            ):
                result.deduped_count += 1
                continue
            async with session.begin_nested():
                filename = (
                    _safe_name(item.file_name) if item.raw_bytes is not None else ""
                )
                key = (
                    f"kb/documents/{digest[:2]}/{digest}/{filename}" if filename else ""
                )
                provenance = {
                    "ingest_method": "crawl",
                    "original_filename": item.file_name,
                    **item.provenance,
                    "fetched_at": datetime.now(UTC).isoformat(),
                    "source_url": item.source_url,
                }
                if item.abstract and item.raw_bytes is None:
                    provenance["abstract"] = item.abstract
                doc = KbDocument(
                    title=item.title,
                    doc_type=item.doc_type,
                    authors=item.authors,
                    venue=item.venue,
                    published_year=item.published_year,
                    doi=item.doi,
                    external_id=item.external_id,
                    source_url=item.source_url,
                    file_name=filename,
                    mime_type=item.mime_type,
                    oss_key=key,
                    sha256=digest,
                    minhash_signature=signature,
                    source_id=source_id,
                    crawl_run_id=crawl_run_id,
                    uploaded_by_id=uploaded_by_id,
                    provenance=provenance,
                    parse_status="pending",
                    review_status="pending",
                )
                session.add(doc)
                await session.flush()
                if item.raw_bytes is not None:
                    await storage.put_bytes(
                        key, item.raw_bytes, content_type=item.mime_type
                    )
            result.documents.append(doc)
            if signature:
                signatures.append(signature)
        except IntegrityError:
            if await session.scalar(
                select(KbDocument.id).where(KbDocument.sha256 == digest)
            ):
                result.deduped_count += 1
                continue
            result.failed_count += 1
            result.errors.append(f"{item.title}: database constraint violation")
        except Exception as exc:  # noqa: BLE001 - isolate per-document storage and validation failures.
            result.failed_count += 1
            result.errors.append(f"{item.title}: {type(exc).__name__}")
    return result
