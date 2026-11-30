from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import HTTPException
from kb_server.glossary import GlossaryNormalizer
from kb_server.models import KbTriple
from kb_server.rag_qa import (
    _claimed_measurement,
    _matching_metrics,
    compare_claim_measurement,
)
from kb_server.retrieval import (
    ChunkRank,
    _vector_channel,
    keyword_terms,
    reciprocal_rank_fusion,
    rerank_candidates,
)
from kb_server.retrieval_graph import find_seed_entities
from kb_server.retrieval_schemas import (
    ChannelName,
    ChannelScores,
    ClaimInput,
    ConflictComparison,
    ConflictSide,
    RetrievedChunk,
    RetrieveRequest,
)
from openai import OpenAIError
from pydantic import ValidationError
from shared_py.ai_hub import ModelHub
from shared_py.model_slots import RerankItem
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


def test_rrf_weights_deduplication_and_ties():
    a, b, c = (UUID(int=i) for i in (1, 2, 3))
    rankings: dict[ChannelName, list[ChunkRank]] = {
        "keyword": [(b, 3.0), (c, 1.0), (c, 0.5)],
        "vector": [(a, 0.9), (c, 0.8)],
    }
    items = reciprocal_rank_fusion(rankings)
    assert [item.chunk_id for item in items] == [c, a, b]
    assert items[0].channels == ["keyword", "vector"]
    assert items[0].scores.model_dump() == {
        "keyword": 1.0,
        "vector": 0.8,
        "graph": None,
        "rrf": 2 / 62,
        "rerank": None,
    }
    weighted = reciprocal_rank_fusion(
        rankings, k=1, weights={"keyword": 3, "vector": 1}
    )
    assert [item.chunk_id for item in weighted] == [b, c, a]


async def test_glossary_expansion_and_graph_seed_matching():
    normalizer = GlossaryNormalizer()
    query = "AD9361 SNR for a custom device"
    normalized, matched = normalizer.normalize_text(query)
    assert normalized == "AD9361 信噪比 for a custom device"
    assert matched == ["AD9361", "信噪比"]
    assert {"snr", "信噪比", "signal-to-noise ratio"} <= set(
        keyword_terms(query, normalized, matched, normalizer)
    )
    canonical, terms = normalizer.normalize_text("信噪比")
    assert "snr" in keyword_terms("信噪比", canonical, terms, normalizer)
    session = AsyncMock(
        spec=AsyncSession,
        scalars=AsyncMock(
            side_effect=[["AD9361", "Custom Device", "AD936"], ["SNR", "信噪比"]]
        ),
    )
    seeds = await find_seed_entities(
        session, query, normalized, matched, normalizer, approved_only=False
    )
    assert seeds == ["AD9361", "Custom Device", "SNR", "信噪比"]
    assert session.scalars.await_count == 2


def test_retrieve_request_rejects_blank_query_and_empty_channels():
    with pytest.raises(ValidationError):
        RetrieveRequest(query="  ")
    with pytest.raises(ValidationError):
        RetrieveRequest(query="OFDM", channels=[])
    assert RetrieveRequest(query="  OFDM\n", channels=["graph", "graph"]).model_dump(
        include={"query", "channels"}
    ) == {"query": "OFDM", "channels": ["graph"]}


@pytest.mark.parametrize("error", [OpenAIError("upstream failure"), None])
async def test_vector_channel_degrades_before_opening_database_session(error):
    query = AsyncMock(return_value=[1.0], side_effect=error)
    resolve = AsyncMock(
        return_value=(
            SimpleNamespace(aembed_query=query),
            SimpleNamespace(model_name="current-model"),
        )
    )
    sessions = AsyncMock()
    result = await _vector_channel(
        cast(async_sessionmaker[AsyncSession], sessions),
        cast(ModelHub, SimpleNamespace(resolve_embeddings=resolve)),
        RetrieveRequest(query="OFDM"),
        20,
    )
    assert result.status == "error"
    assert not result.ranking
    resolve.assert_awaited_once_with("embedding")
    query.assert_awaited_once_with("OFDM")
    sessions.assert_not_called()


def candidate(i):
    return RetrievedChunk(
        chunk_id=UUID(int=i),
        document_id=UUID(int=100 + i),
        document_title=f"Title {i}",
        doc_type="paper",
        venue="",
        published_year=None,
        doi=None,
        chunk_index=0,
        content_type="formula",
        section_path="Methods",
        content=f"Text {i}",
        latex_content=r"x_{1}",
        page_no=i,
        bbox=[1, 2, 3, 4],
        figure_oss_key=None,
        channels=["keyword"],
        scores=ChannelScores(keyword=2.0, rrf=1 / (60 + i)),
    )


@pytest.mark.parametrize("status", [None, 404, 409])
async def test_rerank_reorders_or_falls_back_to_rrf(status):
    request = RetrieveRequest(query="equation", top_k=1)
    items = [candidate(1), candidate(2)]
    rerank = AsyncMock(
        return_value=[RerankItem(index=1, relevance_score=0.91, document="")],
        side_effect=HTTPException(status) if status else None,
    )
    result, reranked = await rerank_candidates(
        cast(ModelHub, AsyncMock(spec=ModelHub, rerank=rerank)), request, items
    )
    rerank.assert_awaited_once_with(
        "equation",
        ["Title 1\nMethods\nText 1\nx_{1}", "Title 2\nMethods\nText 2\nx_{1}"],
        top_n=1,
        slot_key="reranker",
    )
    assert reranked == (status is None)
    assert result == [items[0 if status else 1]]
    assert result[0].scores.rerank == (None if status else 0.91)


def _triple(i, value, unit="dB"):
    return KbTriple(
        id=UUID(int=i),
        document_id=UUID(int=100 + i),
        subject_name="OFDM",
        predicate="ACHIEVES",
        object_name="SNR",
        metric_value=value,
        metric_unit=unit,
        confidence=1.0,
    )


def _side(triple):
    return ConflictSide(
        triple_id=triple.id,
        document_id=triple.document_id,
        document_title="Title",
        chunk_id=None,
        page_no=1,
        bbox=None,
        value=triple.metric_value,
        unit=triple.metric_unit,
        condition="",
    )


@pytest.mark.parametrize(
    ("value", "include_second", "expected"),
    [
        ("62", False, "supported"),
        ("35", False, "contradicted"),
        ("62", True, "conflicting_sources"),
        ("unknown", True, "insufficient_evidence"),
    ],
)
def test_numeric_verdicts(value, include_second, expected):
    a, b = _triple(1, "62"), _triple(2, "48")
    conflicts = [
        ConflictComparison(
            metric_key="正交频分复用::ACHIEVES::信噪比",
            subject_name="OFDM",
            object_name="信噪比",
            predicate="ACHIEVES",
            severity="high",
            side_a=_side(a),
            side_b=_side(b),
            summary="The papers report 62 dB and 48 dB.",
        )
    ]
    verdict, supporting, contradicting = compare_claim_measurement(
        value, "dB", [a, b] if include_second else [a], conflicts
    )
    assert verdict == expected
    assert bool(supporting) == (expected in {"supported", "conflicting_sources"})
    assert bool(contradicting) == (expected in {"contradicted", "conflicting_sources"})


def test_inferred_measurement_distinguishes_part_number_from_value():
    claim = ClaimInput(
        claim_id="c1", text="AD9361 using OFDM achieves an SNR of 62 dB."
    )
    triple = _triple(1, "62")
    matches, key = _matching_metrics(claim, [triple], GlossaryNormalizer())
    assert matches == [triple]
    assert key == "正交频分复用::ACHIEVES::信噪比"
    assert _claimed_measurement(claim, matches) == ("62 dB", None)
    assert (
        compare_claim_measurement("0.062", "GHz", [_triple(2, "62", "MHz")], [])[0]
        == "supported"
    )
