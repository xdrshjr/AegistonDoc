from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StringConstraints, field_validator
from shared_py.auth.schemas import Schema

from .review_schemas import Edge as EdgeLabel
from .review_schemas import KbTripleInfo
from .review_schemas import Vertex as VertexLabel

type ChannelName = Literal["keyword", "vector", "graph"]
CHANNELS: tuple[ChannelName, ...] = ("keyword", "vector", "graph")
type Severity = Literal["low", "medium", "high"]
type Verdict = Literal[
    "supported", "contradicted", "conflicting_sources", "insufficient_evidence"
]
QueryText = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=2000, pattern=r"\S"
    ),
]


class ChannelScores(Schema):
    keyword: float | None = None
    vector: float | None = None
    graph: float | None = None
    rrf: float
    rerank: float | None = None


class RetrievedChunk(Schema):
    chunk_id: UUID
    document_id: UUID
    document_title: str
    doc_type: str
    venue: str
    published_year: int | None
    doi: str | None
    chunk_index: int
    content_type: str
    section_path: str
    content: str
    latex_content: str | None
    page_no: int
    bbox: list[float] | None
    figure_oss_key: str | None
    channels: list[ChannelName]
    scores: ChannelScores


class GraphNodeItem(Schema):
    id: str
    name: str
    label: VertexLabel
    degree: int = 0
    open_conflict_count: int = 0


class GraphEdgeItem(Schema):
    id: str
    source: str
    target: str
    predicate: EdgeLabel
    triple_id: UUID | None = None
    document_id: UUID | None = None
    chunk_id: UUID | None = None
    page_no: int | None = None
    bbox: list[float] | None = None
    metric_value: str | None = None
    metric_unit: str | None = None
    condition: str = ""
    review_status: str = "pending"


class ConflictSide(Schema):
    triple_id: UUID
    document_id: UUID
    document_title: str
    chunk_id: UUID | None
    page_no: int
    bbox: list[float] | None
    value: str
    unit: str | None
    condition: str


class ConflictComparison(Schema):
    conflict_id: UUID | None = None
    metric_key: str
    subject_name: str
    predicate: str
    object_name: str
    severity: Severity
    resolution_status: str = "open"
    side_a: ConflictSide
    side_b: ConflictSide
    summary: str


class RetrieveRequest(Schema):
    query: QueryText
    top_k: int = Field(default=8, ge=1, le=50)
    channels: list[ChannelName] = Field(
        default_factory=lambda: list(CHANNELS), min_length=1
    )
    max_hops: int = Field(default=2, ge=1, le=3)
    use_rerank: bool = True
    doc_types: list[str] = Field(default_factory=list)
    content_types: list[str] = Field(default_factory=list)
    approved_only: bool = False

    @field_validator("channels")
    @classmethod
    def deduplicate_channels(cls, value: list[ChannelName]) -> list[ChannelName]:
        return list(dict.fromkeys(value))


class RetrieveResponse(Schema):
    query: str
    normalized_query: str
    matched_terms: list[str]
    items: list[RetrievedChunk]
    graph_nodes: list[GraphNodeItem]
    graph_edges: list[GraphEdgeItem]
    conflicts: list[ConflictComparison]
    reranked: bool
    channel_status: dict[str, str]
    latency_ms: float
    channel_latencies_ms: dict[str, float]


class QaRequest(RetrieveRequest):
    include_conflicts: bool = True


class CitationItem(Schema):
    index: int
    chunk_id: UUID
    document_id: UUID
    document_title: str
    page_no: int
    bbox: list[float] | None
    section_path: str
    quote: str
    latex_content: str | None = None


class QaResponse(Schema):
    query: str
    answer: str
    citations: list[CitationItem]
    conflicts: list[ConflictComparison]
    retrieved: list[RetrievedChunk]
    synthesized_by: Literal["llm", "extractive_fallback"]
    latency_ms: float


class ClaimInput(Schema):
    claim_id: str = Field(min_length=1, max_length=64)
    text: QueryText
    subject_name: str | None = None
    object_name: str | None = None
    claimed_value: str | None = None
    claimed_unit: str | None = None


class VerifyClaimsRequest(Schema):
    claims: list[ClaimInput] = Field(min_length=1, max_length=20)
    top_k: int = Field(default=6, ge=1, le=20)
    approved_only: bool = False


class ClaimVerdict(Schema):
    claim_id: str
    text: str
    verdict: Verdict
    confidence: float = Field(ge=0.0, le=1.0)
    explanation: str
    supporting_citations: list[CitationItem]
    contradicting_citations: list[CitationItem]
    conflicts: list[ConflictComparison]


class VerifyClaimsResponse(Schema):
    results: list[ClaimVerdict]
    latency_ms: float


class GraphSubgraphResponse(Schema):
    nodes: list[GraphNodeItem]
    edges: list[GraphEdgeItem]
    total_triples: int


class ProvenanceChunkItem(Schema):
    chunk_id: UUID
    document_id: UUID
    document_title: str
    file_name: str
    mime_type: str
    page_no: int
    bbox: list[float] | None
    content_type: str
    section_path: str
    content: str
    latex_content: str | None
    figure_oss_key: str | None
    download_url: str | None
    figure_url: str | None


class GraphProvenanceResponse(Schema):
    entity_name: str | None
    triples: list[KbTripleInfo]
    chunks: list[ProvenanceChunkItem]
    conflicts: list[ConflictComparison]
