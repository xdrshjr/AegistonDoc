from unittest.mock import AsyncMock

import pytest
from kb_server.graph_store import _literal, parse_agtype, upsert_triple_in_graph
from kb_server.models import KB_EMBEDDING_DIM, KbBase, KbDocumentChunk

KB_TABLES = {
    "kb_sources",
    "kb_crawl_runs",
    "kb_documents",
    "kb_document_chunks",
    "kb_glossary_terms",
    "kb_triples",
    "kb_knowledge_versions",
    "kb_conflicts",
    "kb_eval_datasets",
    "kb_eval_items",
    "kb_eval_runs",
    "service_api_keys",
}


def test_storage_metadata():
    assert set(KbBase.metadata.tables) == {f"public.{name}" for name in KB_TABLES}
    assert KbDocumentChunk.embedding.type.dim == KB_EMBEDDING_DIM == 1024


def test_agtype_decoding():
    raw = r'[{"name":"a\"::vertex"}::vertex,{"v":1.5::numeric}::edge]::path'
    assert parse_agtype(raw) == [{"name": 'a"::vertex'}, {"v": 1.5}]
    assert parse_agtype(None) is None
    assert parse_agtype('"信噪比"') == "信噪比"


def test_cypher_literal():
    assert _literal("O'Brien\\$cypher$\n") == r"'O\'Brien\\\u0024cypher\u0024\n'"


@pytest.mark.parametrize(
    "labels",
    [
        ("unknown", "USES", "Metric"),
        ("Device", "unknown", "Metric"),
        ("Device", "USES", "unknown"),
    ],
)
async def test_unknown_label_rejected_before_query(labels):
    session = AsyncMock()
    with pytest.raises(ValueError):
        await upsert_triple_in_graph(session, "a", labels[0], labels[1], "b", labels[2])
    session.execute.assert_not_called()
