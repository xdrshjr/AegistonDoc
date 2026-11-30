"""Create KB storage and initialize the domain graph."""

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import Vector
from sqlalchemy.dialects import postgresql

revision = "6b37a24cf819"
down_revision = "543994fdca0e"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute('SET LOCAL search_path = ag_catalog, "$user", public')
    op.create_table(
        "kb_eval_datasets",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("domain", sa.String(length=64), nullable=False),
        sa.Column("created_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["created_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_eval_datasets_created_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_eval_datasets")),
        sa.UniqueConstraint("name", name=op.f("uq_kb_eval_datasets_name")),
        schema="public",
    )
    op.create_table(
        "kb_glossary_terms",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("canonical_name", sa.String(length=128), nullable=False),
        sa.Column("aliases", postgresql.JSONB(), nullable=False),
        sa.Column("category", sa.String(length=32), nullable=False),
        sa.Column("unit", sa.String(length=64), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("review_status", sa.String(length=32), nullable=False),
        sa.Column("updated_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["updated_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_glossary_terms_updated_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_glossary_terms")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_glossary_terms_canonical_name"),
        "kb_glossary_terms",
        ["canonical_name"],
        unique=True,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_glossary_terms_category"),
        "kb_glossary_terms",
        ["category"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_knowledge_versions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("entity_type", sa.String(length=32), nullable=False),
        sa.Column("entity_id", sa.Uuid(), nullable=False),
        sa.Column("version_no", sa.Integer(), nullable=False),
        sa.Column("snapshot", postgresql.JSONB(), nullable=False),
        sa.Column("change_reason", sa.String(length=256), nullable=False),
        sa.Column("changed_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["changed_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_knowledge_versions_changed_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_knowledge_versions")),
        sa.UniqueConstraint(
            "entity_type",
            "entity_id",
            "version_no",
            name=op.f("uq_kb_knowledge_versions_entity_type_entity_id_version_no"),
        ),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_knowledge_versions_entity_id"),
        "kb_knowledge_versions",
        ["entity_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_knowledge_versions_entity_type"),
        "kb_knowledge_versions",
        ["entity_type"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_sources",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("source_type", sa.String(length=32), nullable=False),
        sa.Column("base_url", sa.String(length=512), nullable=False),
        sa.Column("cron_expr", sa.String(length=64), nullable=True),
        sa.Column("rate_limit_rpm", sa.Integer(), nullable=False),
        sa.Column("config", postgresql.JSONB(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("last_run_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["created_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_sources_created_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_sources")),
        sa.UniqueConstraint("name", name=op.f("uq_kb_sources_name")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_sources_source_type"),
        "kb_sources",
        ["source_type"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "service_api_keys",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("key_prefix", sa.String(length=32), nullable=False),
        sa.Column("key_hash", sa.String(length=64), nullable=False),
        sa.Column("scopes", postgresql.JSONB(), nullable=False),
        sa.Column("rate_limit_rpm", sa.Integer(), nullable=False),
        sa.Column("allowed_ips", postgresql.JSONB(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["created_by_id"],
            ["public.users.id"],
            name=op.f("fk_service_api_keys_created_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_service_api_keys")),
        sa.UniqueConstraint("name", name=op.f("uq_service_api_keys_name")),
        schema="public",
    )
    op.create_index(
        op.f("ix_service_api_keys_key_hash"),
        "service_api_keys",
        ["key_hash"],
        unique=True,
        schema="public",
    )
    op.create_index(
        op.f("ix_service_api_keys_key_prefix"),
        "service_api_keys",
        ["key_prefix"],
        unique=True,
        schema="public",
    )
    op.create_table(
        "kb_crawl_runs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), nullable=True),
        sa.Column("trigger_type", sa.String(length=32), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("celery_task_id", sa.String(length=128), nullable=True),
        sa.Column("fetched_count", sa.Integer(), nullable=False),
        sa.Column("ingested_count", sa.Integer(), nullable=False),
        sa.Column("deduped_count", sa.Integer(), nullable=False),
        sa.Column("failed_count", sa.Integer(), nullable=False),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("stats", postgresql.JSONB(), nullable=False),
        sa.Column("triggered_by_id", sa.Uuid(), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["source_id"],
            ["public.kb_sources.id"],
            name=op.f("fk_kb_crawl_runs_source_id_kb_sources"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["triggered_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_crawl_runs_triggered_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_crawl_runs")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_crawl_runs_celery_task_id"),
        "kb_crawl_runs",
        ["celery_task_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_crawl_runs_source_id"),
        "kb_crawl_runs",
        ["source_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_crawl_runs_status"),
        "kb_crawl_runs",
        ["status"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_eval_items",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("dataset_id", sa.Uuid(), nullable=False),
        sa.Column("question", sa.Text(), nullable=False),
        sa.Column("ground_truth", sa.Text(), nullable=False),
        sa.Column("expected_doc_ids", postgresql.JSONB(), nullable=False),
        sa.Column("expected_metrics", postgresql.JSONB(), nullable=False),
        sa.Column("tags", postgresql.JSONB(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["dataset_id"],
            ["public.kb_eval_datasets.id"],
            name=op.f("fk_kb_eval_items_dataset_id_kb_eval_datasets"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_eval_items")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_eval_items_dataset_id"),
        "kb_eval_items",
        ["dataset_id"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_eval_runs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("dataset_id", sa.Uuid(), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("recall", sa.Double(), nullable=True),
        sa.Column("precision", sa.Double(), nullable=True),
        sa.Column("faithfulness", sa.Double(), nullable=True),
        sa.Column("citation_traceability", sa.Double(), nullable=True),
        sa.Column("p95_latency_ms", sa.Double(), nullable=True),
        sa.Column("item_results", postgresql.JSONB(), nullable=False),
        sa.Column("summary", postgresql.JSONB(), nullable=False),
        sa.Column("triggered_by_id", sa.Uuid(), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["dataset_id"],
            ["public.kb_eval_datasets.id"],
            name=op.f("fk_kb_eval_runs_dataset_id_kb_eval_datasets"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["triggered_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_eval_runs_triggered_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_eval_runs")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_eval_runs_dataset_id"),
        "kb_eval_runs",
        ["dataset_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_eval_runs_status"),
        "kb_eval_runs",
        ["status"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_documents",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("source_id", sa.Uuid(), nullable=True),
        sa.Column("crawl_run_id", sa.Uuid(), nullable=True),
        sa.Column("title", sa.String(length=512), nullable=False),
        sa.Column("doc_type", sa.String(length=32), nullable=False),
        sa.Column("authors", postgresql.JSONB(), nullable=False),
        sa.Column("venue", sa.String(length=256), nullable=False),
        sa.Column("published_year", sa.Integer(), nullable=True),
        sa.Column("doi", sa.String(length=128), nullable=True),
        sa.Column("external_id", sa.String(length=128), nullable=True),
        sa.Column("source_url", sa.String(length=1024), nullable=False),
        sa.Column("file_name", sa.String(length=256), nullable=False),
        sa.Column("mime_type", sa.String(length=128), nullable=False),
        sa.Column("oss_key", sa.String(length=512), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("minhash_signature", postgresql.JSONB(), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=False),
        sa.Column("parse_status", sa.String(length=32), nullable=False),
        sa.Column("review_status", sa.String(length=32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("provenance", postgresql.JSONB(), nullable=False),
        sa.Column("uploaded_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["crawl_run_id"],
            ["public.kb_crawl_runs.id"],
            name=op.f("fk_kb_documents_crawl_run_id_kb_crawl_runs"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["source_id"],
            ["public.kb_sources.id"],
            name=op.f("fk_kb_documents_source_id_kb_sources"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["uploaded_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_documents_uploaded_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_documents")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_crawl_run_id"),
        "kb_documents",
        ["crawl_run_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_doc_type"),
        "kb_documents",
        ["doc_type"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_doi"),
        "kb_documents",
        ["doi"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_external_id"),
        "kb_documents",
        ["external_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        "ix_kb_documents_fulltext",
        "kb_documents",
        ["title", "venue"],
        unique=False,
        schema="public",
        postgresql_using="pgroonga",
    )
    op.create_index(
        op.f("ix_kb_documents_parse_status"),
        "kb_documents",
        ["parse_status"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_published_year"),
        "kb_documents",
        ["published_year"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_review_status"),
        "kb_documents",
        ["review_status"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_sha256"),
        "kb_documents",
        ["sha256"],
        unique=True,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_documents_source_id"),
        "kb_documents",
        ["source_id"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_document_chunks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("document_id", sa.Uuid(), nullable=False),
        sa.Column("chunk_index", sa.Integer(), nullable=False),
        sa.Column("content_type", sa.String(length=32), nullable=False),
        sa.Column("section_path", sa.String(length=512), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("latex_content", sa.Text(), nullable=True),
        sa.Column("structured_data", postgresql.JSONB(), nullable=False),
        sa.Column("page_no", sa.Integer(), nullable=False),
        sa.Column("bbox", postgresql.JSONB(), nullable=True),
        sa.Column("figure_oss_key", sa.String(length=512), nullable=True),
        sa.Column("embedding", Vector(dim=1024), nullable=True),
        sa.Column("embedding_model", sa.String(length=128), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["document_id"],
            ["public.kb_documents.id"],
            name=op.f("fk_kb_document_chunks_document_id_kb_documents"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_document_chunks")),
        sa.UniqueConstraint(
            "document_id",
            "chunk_index",
            name=op.f("uq_kb_document_chunks_document_id_chunk_index"),
        ),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_document_chunks_content_type"),
        "kb_document_chunks",
        ["content_type"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_document_chunks_document_id"),
        "kb_document_chunks",
        ["document_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        "ix_kb_document_chunks_embedding_hnsw",
        "kb_document_chunks",
        ["embedding"],
        unique=False,
        schema="public",
        postgresql_using="hnsw",
        postgresql_ops={"embedding": "public.vector_cosine_ops"},
    )
    op.create_index(
        "ix_kb_document_chunks_fulltext",
        "kb_document_chunks",
        ["content", "latex_content"],
        unique=False,
        schema="public",
        postgresql_using="pgroonga",
    )
    op.create_table(
        "kb_triples",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("document_id", sa.Uuid(), nullable=False),
        sa.Column("chunk_id", sa.Uuid(), nullable=True),
        sa.Column("subject_name", sa.String(length=256), nullable=False),
        sa.Column("subject_type", sa.String(length=32), nullable=False),
        sa.Column("predicate", sa.String(length=64), nullable=False),
        sa.Column("object_name", sa.String(length=256), nullable=False),
        sa.Column("object_type", sa.String(length=32), nullable=False),
        sa.Column("metric_value", sa.String(length=128), nullable=True),
        sa.Column("metric_unit", sa.String(length=64), nullable=True),
        sa.Column("condition", sa.String(length=256), nullable=False),
        sa.Column("page_no", sa.Integer(), nullable=False),
        sa.Column("bbox", postgresql.JSONB(), nullable=True),
        sa.Column("confidence", sa.Double(), nullable=False),
        sa.Column("review_status", sa.String(length=32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("age_edge_id", sa.String(length=128), nullable=True),
        sa.Column("reviewed_by_id", sa.Uuid(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["chunk_id"],
            ["public.kb_document_chunks.id"],
            name=op.f("fk_kb_triples_chunk_id_kb_document_chunks"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["document_id"],
            ["public.kb_documents.id"],
            name=op.f("fk_kb_triples_document_id_kb_documents"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["reviewed_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_triples_reviewed_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_triples")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_chunk_id"),
        "kb_triples",
        ["chunk_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_document_id"),
        "kb_triples",
        ["document_id"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_object_name"),
        "kb_triples",
        ["object_name"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_object_type"),
        "kb_triples",
        ["object_type"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_predicate"),
        "kb_triples",
        ["predicate"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_review_status"),
        "kb_triples",
        ["review_status"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_subject_name"),
        "kb_triples",
        ["subject_name"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_triples_subject_type"),
        "kb_triples",
        ["subject_type"],
        unique=False,
        schema="public",
    )
    op.create_table(
        "kb_conflicts",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("metric_key", sa.String(length=256), nullable=False),
        sa.Column("subject_name", sa.String(length=256), nullable=False),
        sa.Column("predicate", sa.String(length=64), nullable=False),
        sa.Column("triple_a_id", sa.Uuid(), nullable=False),
        sa.Column("triple_b_id", sa.Uuid(), nullable=False),
        sa.Column("value_a", sa.String(length=256), nullable=False),
        sa.Column("value_b", sa.String(length=256), nullable=False),
        sa.Column("severity", sa.String(length=32), nullable=False),
        sa.Column("resolution_status", sa.String(length=32), nullable=False),
        sa.Column("resolution_note", sa.Text(), nullable=False),
        sa.Column("resolved_by_id", sa.Uuid(), nullable=True),
        sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["resolved_by_id"],
            ["public.users.id"],
            name=op.f("fk_kb_conflicts_resolved_by_id_users"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["triple_a_id"],
            ["public.kb_triples.id"],
            name=op.f("fk_kb_conflicts_triple_a_id_kb_triples"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["triple_b_id"],
            ["public.kb_triples.id"],
            name=op.f("fk_kb_conflicts_triple_b_id_kb_triples"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_kb_conflicts")),
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_conflicts_metric_key"),
        "kb_conflicts",
        ["metric_key"],
        unique=False,
        schema="public",
    )
    op.create_index(
        op.f("ix_kb_conflicts_resolution_status"),
        "kb_conflicts",
        ["resolution_status"],
        unique=False,
        schema="public",
    )
    op.execute("""
        DO $$
        DECLARE
            label_name name;
            graph_oid oid;
        BEGIN
            IF NOT EXISTS (SELECT FROM ag_catalog.ag_graph WHERE name = 'kb_kg') THEN
                PERFORM ag_catalog.create_graph('kb_kg');
            END IF;
            SELECT graphid INTO STRICT graph_oid FROM ag_catalog.ag_graph WHERE name = 'kb_kg';
            FOREACH label_name IN ARRAY ARRAY['Metric', 'Algorithm', 'Device', 'Literature'] LOOP
                IF NOT EXISTS (SELECT FROM ag_catalog.ag_label WHERE graph = graph_oid AND name = label_name) THEN
                    EXECUTE format('SELECT ag_catalog.create_vlabel(''kb_kg'', %L)', label_name);
                END IF;
            END LOOP;
            FOREACH label_name IN ARRAY ARRAY['APPLIES_TO', 'MEASURES', 'CITES', 'USES', 'ACHIEVES', 'BELONGS_TO'] LOOP
                IF NOT EXISTS (SELECT FROM ag_catalog.ag_label WHERE graph = graph_oid AND name = label_name) THEN
                    EXECUTE format('SELECT ag_catalog.create_elabel(''kb_kg'', %L)', label_name);
                END IF;
            END LOOP;
        END $$
    """)
    op.execute("GRANT USAGE, CREATE ON SCHEMA kb_kg TO app_user")
    op.execute(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA kb_kg TO app_user"
    )
    op.execute(
        "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA kb_kg TO app_user"
    )
    op.execute(
        "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA kb_kg GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user"
    )
    op.execute(
        "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA kb_kg GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO app_user"
    )
    op.execute("SET LOCAL search_path = pg_catalog")


def downgrade() -> None:
    op.execute('SET LOCAL search_path = ag_catalog, "$user", public')
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT FROM ag_catalog.ag_graph WHERE name = 'kb_kg') THEN
                PERFORM ag_catalog.drop_graph('kb_kg', true);
            END IF;
        END $$
    """)
    op.execute("SET LOCAL search_path = pg_catalog")
    for table in (
        "kb_conflicts",
        "kb_triples",
        "kb_document_chunks",
        "kb_documents",
        "kb_crawl_runs",
        "kb_sources",
        "kb_eval_runs",
        "kb_eval_items",
        "kb_eval_datasets",
        "kb_knowledge_versions",
        "kb_glossary_terms",
        "service_api_keys",
    ):
        op.drop_table(table, schema="public")
