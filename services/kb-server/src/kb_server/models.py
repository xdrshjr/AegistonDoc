from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from pgvector.sqlalchemy import Vector
from shared_py.db.base import Base
from shared_py.db.models import User
from sqlalchemy import (
    DateTime,
    ForeignKey,
    Index,
    MetaData,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

KB_EMBEDDING_DIM = 1024


class KbBase(DeclarativeBase):
    metadata = MetaData(
        schema="public", naming_convention=Base.metadata.naming_convention
    )


class KbSource(KbBase):
    __tablename__ = "kb_sources"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(128), unique=True)
    source_type: Mapped[str] = mapped_column(String(32), index=True)
    base_url: Mapped[str] = mapped_column(String(512), default="")
    cron_expr: Mapped[str | None] = mapped_column(String(64))
    rate_limit_rpm: Mapped[int] = mapped_column(default=30)
    config: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    enabled: Mapped[bool] = mapped_column(default=True)
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbCrawlRun(KbBase):
    __tablename__ = "kb_crawl_runs"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    source_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.kb_sources.id", ondelete="SET NULL"), index=True
    )
    trigger_type: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(32), index=True)
    celery_task_id: Mapped[str | None] = mapped_column(String(128), index=True)
    fetched_count: Mapped[int] = mapped_column(default=0)
    ingested_count: Mapped[int] = mapped_column(default=0)
    deduped_count: Mapped[int] = mapped_column(default=0)
    failed_count: Mapped[int] = mapped_column(default=0)
    error_message: Mapped[str | None] = mapped_column(Text)
    stats: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    triggered_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class KbDocument(KbBase):
    __tablename__ = "kb_documents"
    __table_args__ = (
        Index(
            "ix_kb_documents_fulltext", "title", "venue", postgresql_using="pgroonga"
        ),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    source_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.kb_sources.id", ondelete="SET NULL"), index=True
    )
    crawl_run_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.kb_crawl_runs.id", ondelete="SET NULL"), index=True
    )
    title: Mapped[str] = mapped_column(String(512))
    doc_type: Mapped[str] = mapped_column(String(32), index=True)
    authors: Mapped[list[str]] = mapped_column(JSONB, default=list)
    venue: Mapped[str] = mapped_column(String(256), default="")
    published_year: Mapped[int | None] = mapped_column(index=True)
    doi: Mapped[str | None] = mapped_column(String(128), index=True)
    external_id: Mapped[str | None] = mapped_column(String(128), index=True)
    source_url: Mapped[str] = mapped_column(String(1024), default="")
    file_name: Mapped[str] = mapped_column(String(256), default="")
    mime_type: Mapped[str] = mapped_column(String(128), default="application/pdf")
    oss_key: Mapped[str] = mapped_column(String(512), default="")
    sha256: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    minhash_signature: Mapped[list[int]] = mapped_column(JSONB, default=list)
    page_count: Mapped[int] = mapped_column(default=0)
    parse_status: Mapped[str] = mapped_column(String(32), index=True, default="pending")
    review_status: Mapped[str] = mapped_column(
        String(32), index=True, default="pending"
    )
    version: Mapped[int] = mapped_column(default=1)
    provenance: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    uploaded_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbDocumentChunk(KbBase):
    @property
    def has_embedding(self) -> bool:
        return self.embedding is not None

    __tablename__ = "kb_document_chunks"
    __table_args__ = (
        UniqueConstraint("document_id", "chunk_index"),
        Index(
            "ix_kb_document_chunks_fulltext",
            "content",
            "latex_content",
            postgresql_using="pgroonga",
        ),
        Index(
            "ix_kb_document_chunks_embedding_hnsw",
            "embedding",
            postgresql_using="hnsw",
            postgresql_ops={"embedding": "public.vector_cosine_ops"},
        ),
    )

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    document_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_documents.id", ondelete="CASCADE"), index=True
    )
    chunk_index: Mapped[int] = mapped_column()
    content_type: Mapped[str] = mapped_column(String(32), index=True)
    section_path: Mapped[str] = mapped_column(String(512), default="")
    content: Mapped[str] = mapped_column(Text)
    latex_content: Mapped[str | None] = mapped_column(Text)
    structured_data: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    page_no: Mapped[int] = mapped_column(default=1)
    bbox: Mapped[list[float] | None] = mapped_column(JSONB)
    figure_oss_key: Mapped[str | None] = mapped_column(String(512))
    embedding: Mapped[Any] = mapped_column(Vector(KB_EMBEDDING_DIM), nullable=True)
    embedding_model: Mapped[str] = mapped_column(String(128), default="bge-m3")
    version: Mapped[int] = mapped_column(default=1)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class KbGlossaryTerm(KbBase):
    __tablename__ = "kb_glossary_terms"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    canonical_name: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    aliases: Mapped[list[str]] = mapped_column(JSONB, default=list)
    category: Mapped[str] = mapped_column(String(32), index=True)
    unit: Mapped[str] = mapped_column(String(64), default="")
    description: Mapped[str] = mapped_column(Text, default="")
    review_status: Mapped[str] = mapped_column(String(32), default="approved")
    updated_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbTriple(KbBase):
    __tablename__ = "kb_triples"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    document_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_documents.id", ondelete="CASCADE"), index=True
    )
    chunk_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("public.kb_document_chunks.id", ondelete="SET NULL"), index=True
    )
    subject_name: Mapped[str] = mapped_column(String(256), index=True)
    subject_type: Mapped[str] = mapped_column(String(32), index=True)
    predicate: Mapped[str] = mapped_column(String(64), index=True)
    object_name: Mapped[str] = mapped_column(String(256), index=True)
    object_type: Mapped[str] = mapped_column(String(32), index=True)
    metric_value: Mapped[str | None] = mapped_column(String(128))
    metric_unit: Mapped[str | None] = mapped_column(String(64))
    condition: Mapped[str] = mapped_column(String(256), default="")
    page_no: Mapped[int] = mapped_column(default=1)
    bbox: Mapped[list[float] | None] = mapped_column(JSONB)
    confidence: Mapped[float] = mapped_column(default=1.0)
    review_status: Mapped[str] = mapped_column(
        String(32), index=True, default="pending"
    )
    version: Mapped[int] = mapped_column(default=1)
    age_edge_id: Mapped[str | None] = mapped_column(String(128))
    reviewed_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbKnowledgeVersion(KbBase):
    __tablename__ = "kb_knowledge_versions"
    __table_args__ = (UniqueConstraint("entity_type", "entity_id", "version_no"),)

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    entity_type: Mapped[str] = mapped_column(String(32), index=True)
    entity_id: Mapped[UUID] = mapped_column(index=True)
    version_no: Mapped[int] = mapped_column()
    snapshot: Mapped[dict[str, Any]] = mapped_column(JSONB)
    change_reason: Mapped[str] = mapped_column(String(256), default="")
    changed_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class KbConflict(KbBase):
    __tablename__ = "kb_conflicts"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    metric_key: Mapped[str] = mapped_column(Text, index=True)
    subject_name: Mapped[str] = mapped_column(String(256))
    predicate: Mapped[str] = mapped_column(String(64))
    triple_a_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_triples.id", ondelete="CASCADE")
    )
    triple_b_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_triples.id", ondelete="CASCADE")
    )
    value_a: Mapped[str] = mapped_column(String(256))
    value_b: Mapped[str] = mapped_column(String(256))
    severity: Mapped[str] = mapped_column(String(32), default="medium")
    resolution_status: Mapped[str] = mapped_column(
        String(32), index=True, default="open"
    )
    resolution_note: Mapped[str] = mapped_column(Text, default="")
    resolved_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbEvalDataset(KbBase):
    __tablename__ = "kb_eval_datasets"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(128), unique=True)
    description: Mapped[str] = mapped_column(Text, default="")
    domain: Mapped[str] = mapped_column(String(64), default="signal_processing")
    created_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class KbEvalItem(KbBase):
    __tablename__ = "kb_eval_items"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    dataset_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_eval_datasets.id", ondelete="CASCADE"), index=True
    )
    question: Mapped[str] = mapped_column(Text)
    ground_truth: Mapped[str] = mapped_column(Text)
    expected_doc_ids: Mapped[list[str]] = mapped_column(JSONB, default=list)
    expected_metrics: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    tags: Mapped[list[str]] = mapped_column(JSONB, default=list)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class KbEvalRun(KbBase):
    __tablename__ = "kb_eval_runs"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    dataset_id: Mapped[UUID] = mapped_column(
        ForeignKey("public.kb_eval_datasets.id", ondelete="CASCADE"), index=True
    )
    status: Mapped[str] = mapped_column(String(32), index=True)
    recall: Mapped[float | None] = mapped_column()
    precision: Mapped[float | None] = mapped_column()
    faithfulness: Mapped[float | None] = mapped_column()
    citation_traceability: Mapped[float | None] = mapped_column()
    p95_latency_ms: Mapped[float | None] = mapped_column()
    item_results: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list)
    summary: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    triggered_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class ServiceApiKey(KbBase):
    __tablename__ = "service_api_keys"

    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    name: Mapped[str] = mapped_column(String(128), unique=True)
    key_prefix: Mapped[str] = mapped_column(String(32), unique=True, index=True)
    key_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    scopes: Mapped[list[str]] = mapped_column(JSONB, default=list)
    rate_limit_rpm: Mapped[int] = mapped_column(default=120)
    allowed_ips: Mapped[list[str]] = mapped_column(JSONB, default=list)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by_id: Mapped[UUID | None] = mapped_column(
        ForeignKey(User.id, ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
