import asyncio
import hashlib
import os
import socket
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from kb_server.graph_store import (
    EDGE_LABELS,
    VERTEX_LABELS,
    query_neighbors,
    upsert_triple_in_graph,
)
from kb_server.models import (
    KbBase,
    KbConflict,
    KbCrawlRun,
    KbDocument,
    KbDocumentChunk,
    KbEvalDataset,
    KbEvalItem,
    KbEvalRun,
    KbGlossaryTerm,
    KbKnowledgeVersion,
    KbSource,
    KbTriple,
    ServiceApiKey,
)
from shared_py.config import get_kb_settings
from shared_py.db.session import DatabaseManager
from sqlalchemy import select, text
from sqlalchemy.engine import make_url


async def admin_sql(url, sql):
    conn = await asyncpg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False)
    )
    try:
        return await conn.fetch(sql)
    finally:
        await conn.close()


@pytest.fixture(scope="module")
def kb_database():
    try:
        with socket.create_connection(("127.0.0.1", 5432), timeout=2):
            pass
    except OSError:
        if os.getenv("CI") == "true":
            pytest.skip("Local port 5432 unavailable in CI")
        raise
    settings = get_kb_settings()
    migration = make_url(settings.migration_database_url)
    runtime = make_url(settings.database_url)
    assert all(
        url.host == "127.0.0.1" and url.port == 5432 for url in (migration, runtime)
    )
    assert migration.username == "postgres" and runtime.username == "app_user"
    name = f"kb_test_{uuid4().hex}"
    maintenance = migration.set(database="postgres")
    migration = migration.set(database=name)
    asyncio.run(admin_sql(maintenance, f"CREATE DATABASE {name}"))
    try:
        for sql in (
            "CREATE EXTENSION pgroonga",
            "CREATE EXTENSION vector",
            "CREATE EXTENSION age",
            "GRANT USAGE ON SCHEMA ag_catalog TO app_user",
            "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user",
        ):
            asyncio.run(admin_sql(migration, sql))
        config = Config(Path(__file__).resolve().parents[1] / "alembic.ini")
        config.set_main_option(
            "sqlalchemy.url",
            migration.render_as_string(hide_password=False).replace("%", "%%"),
        )
        command.upgrade(config, "head")
        yield (
            config,
            migration,
            runtime.set(database=name).render_as_string(hide_password=False),
        )
    finally:
        asyncio.run(admin_sql(maintenance, f"DROP DATABASE {name}"))


@pytest.fixture
async def session(kb_database):
    db = DatabaseManager(kb_database[2])
    try:
        async with db.session_factory.begin() as session:
            assert await session.scalar(text("SELECT current_user")) == "app_user"
            assert await session.scalar(
                text("SELECT NOT rolsuper FROM pg_roles WHERE rolname=current_user")
            )
            yield session
    finally:
        await db.dispose()


async def test_runtime_schema(session):
    tables = (
        await session.execute(
            text("""
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
        AND (tablename LIKE 'kb_%' OR tablename = 'service_api_keys')
        AND NOT EXISTS (
            SELECT FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p
            WHERE NOT has_table_privilege(current_user, format('public.%I', tablename), p)
        )
    """)
        )
    ).scalars()
    assert {f"public.{t}" for t in tables} == set(KbBase.metadata.tables)
    indexes = dict(
        (
            await session.execute(
                text("""
        SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'
    """)
            )
        ).all()
    )
    assert "USING hnsw" in indexes["ix_kb_document_chunks_embedding_hnsw"]
    assert "vector_cosine_ops" in indexes["ix_kb_document_chunks_embedding_hnsw"]
    assert "USING pgroonga" in indexes["ix_kb_document_chunks_fulltext"]
    assert "USING pgroonga" in indexes["ix_kb_documents_fulltext"]


async def test_hybrid_retrieval(session):
    source = KbSource(name="Test collection", source_type="batch_upload")
    session.add(source)
    await session.flush()
    run = KbCrawlRun(source_id=source.id, trigger_type="upload", status="succeeded")
    session.add(run)
    await session.flush()
    doc = KbDocument(
        title="AD9361 receiver",
        doc_type="datasheet",
        sha256="a" * 64,
        source_id=source.id,
        crawl_run_id=run.id,
    )
    session.add(doc)
    await session.flush()
    embedding = [1.0] + [0.0] * 1023
    first = KbDocumentChunk(
        document_id=doc.id,
        chunk_index=0,
        content_type="formula",
        content="AD9361 接收机信噪比",
        latex_content=r"\mathrm{SNR} = 10\log_{10}(P_s/P_n)",
        embedding=embedding,
    )
    other = KbDocumentChunk(
        document_id=doc.id,
        chunk_index=1,
        content_type="text",
        content="Unrelated text",
        embedding=[0.0, 1.0] + [0.0] * 1022,
    )
    session.add_all([first, other])
    await session.flush()
    for column, term in [
        (KbDocumentChunk.content, "AD9361"),
        (KbDocumentChunk.content, "信噪比"),
        (KbDocumentChunk.latex_content, r"\log_{10}"),
    ]:
        assert (
            await session.scalars(
                select(KbDocumentChunk.id).where(column.op("&@")(term))
            )
        ).all() == [first.id]
    assert (
        await session.scalars(
            select(KbDocumentChunk.id).order_by(
                KbDocumentChunk.embedding.cosine_distance(embedding)
            )
        )
    ).all() == [first.id, other.id]


async def test_graph_paths(session):
    edge = await upsert_triple_in_graph(
        session, "AD9361", "Device", "USES", "OFDM", "Algorithm"
    )
    assert (
        await upsert_triple_in_graph(
            session, "AD9361", "Device", "USES", "OFDM", "Algorithm"
        )
        == edge
    )
    await upsert_triple_in_graph(
        session, "OFDM", "Algorithm", "ACHIEVES", "信噪比", "Metric"
    )
    paths = await query_neighbors(session, ["AD9361"])
    assert len(paths) == 2
    path = max(paths, key=len)
    assert [v["properties"]["name"] for v in path[::2]] == ["AD9361", "OFDM", "信噪比"]
    assert [e["label"] for e in path[1::2]] == ["USES", "ACHIEVES"]
    name = r"O'Brien\$cypher$::vertex"
    await upsert_triple_in_graph(session, name, "Device", "USES", "OFDM", "Algorithm")
    (quoted,) = await query_neighbors(session, [name], max_hops=1)
    assert quoted[0]["properties"]["name"] == name


async def test_audit_evaluation_and_keys(session):
    doc = KbDocument(title="Receiver metrics", doc_type="report", sha256="b" * 64)
    dataset = KbEvalDataset(name="Receiver benchmarks")
    session.add_all([doc, dataset])
    await session.flush()
    triples = [
        KbTriple(
            document_id=doc.id,
            subject_name="OFDM",
            subject_type="Algorithm",
            predicate="ACHIEVES",
            object_name="信噪比",
            object_type="Metric",
            metric_value=v,
        )
        for v in ("12", "15")
    ]
    session.add_all(triples)
    await session.flush()
    # Exercise persistence, update, reload and removal for each audit entity.
    cases = [
        (
            KbKnowledgeVersion(
                entity_type="document",
                entity_id=doc.id,
                version_no=1,
                snapshot={"title": doc.title},
            ),
            "change_reason",
            "corrected",
        ),
        (
            KbConflict(
                metric_key="OFDM:SNR",
                subject_name="OFDM",
                predicate="ACHIEVES",
                triple_a_id=triples[0].id,
                triple_b_id=triples[1].id,
                value_a="12",
                value_b="15",
            ),
            "resolution_status",
            "resolved",
        ),
        (
            KbEvalItem(
                dataset_id=dataset.id, question="Which chip?", ground_truth="AD9361"
            ),
            "tags",
            ["radio"],
        ),
        (KbEvalRun(dataset_id=dataset.id, status="running"), "recall", 0.9),
        (
            ServiceApiKey(
                name="retriever",
                key_prefix="kb_test",
                key_hash=hashlib.sha256(os.urandom(32)).hexdigest(),
            ),
            "scopes",
            ["kb:retrieve"],
        ),
        (
            KbGlossaryTerm(canonical_name="信噪比", category="metric"),
            "aliases",
            ["SNR"],
        ),
        (dataset, "description", "Reviewed"),
    ]
    for row, field, value in cases:
        session.add(row)
        await session.flush()
        setattr(row, field, value)
        await session.flush()
        await session.refresh(row)
        assert getattr(row, field) == value
        await session.delete(row)
        await session.flush()
        assert await session.get(type(row), row.id) is None


def test_migration_round_trip(kb_database):
    config, migration, _ = kb_database

    def rows(sql):
        return [r[0] for r in asyncio.run(admin_sql(migration, sql))]

    tables = "SELECT tablename FROM pg_tables WHERE schemaname='public' AND (tablename LIKE 'kb_%' OR tablename='service_api_keys')"
    graph = "SELECT name FROM ag_catalog.ag_graph WHERE name='kb_kg'"
    command.downgrade(config, "543994fdca0e")
    assert not rows(tables) and not rows(graph)
    assert not rows("SELECT nspname FROM pg_namespace WHERE nspname='kb_kg'")
    assert rows("SELECT version_num FROM public.alembic_version") == ["543994fdca0e"]
    command.upgrade(config, "head")
    assert {f"public.{t}" for t in rows(tables)} == set(KbBase.metadata.tables)
    assert rows(graph) == ["kb_kg"]
    assert set(
        rows(
            "SELECT l.name FROM ag_catalog.ag_label l JOIN ag_catalog.ag_graph g ON g.graphid=l.graph WHERE g.name='kb_kg'"
        )
    ) >= set(VERTEX_LABELS + EDGE_LABELS)
