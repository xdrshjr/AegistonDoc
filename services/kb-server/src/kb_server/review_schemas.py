from datetime import datetime
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from pydantic import Field, StringConstraints, model_validator
from shared_py.auth.schemas import Schema

from .crawl_routes import KbDocumentInfo

type ReviewStatus = Literal["approved", "pending", "rejected"]
type Vertex = Literal["Metric", "Algorithm", "Device", "Literature"]
type Edge = Literal["APPLIES_TO", "MEASURES", "CITES", "USES", "ACHIEVES", "BELONGS_TO"]
Name = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)
]
TermName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
]
Box = Annotated[list[float], Field(min_length=4, max_length=4)]
Reason = Annotated[str, Field(max_length=256)]


class KbDocumentDetail(KbDocumentInfo):
    chunk_count: int
    triple_count: int
    open_conflict_count: int


class KbDocumentChunkInfo(Schema):
    id: UUID
    document_id: UUID
    chunk_index: int
    content_type: str
    section_path: str
    content: str
    latex_content: str | None
    structured_data: dict[str, Any]
    page_no: int
    bbox: Box | None
    figure_oss_key: str | None
    has_embedding: bool
    embedding_model: str
    version: int


class ReembedDocumentResponse(Schema):
    document_id: UUID
    embedded_count: int
    skipped_empty_count: int
    embedding_model: str


class KbEmbeddingSpaceSummary(Schema):
    embedding_model_counts: dict[str, int] = Field(
        description="Counts of embedded chunks by model. An empty key denotes a legacy vector without a model name."
    )
    missing_count: int


class TripleFields(Schema):
    subject_name: Name
    subject_type: Vertex
    predicate: Edge
    object_name: Name
    object_type: Vertex
    metric_value: TermName | None = None
    metric_unit: Annotated[str, Field(max_length=64)] | None = None
    condition: Reason = ""
    confidence: float = Field(default=1, ge=0, le=1)


class CreateKbTriple(TripleFields):
    document_id: UUID
    chunk_id: UUID | None = None
    page_no: int = Field(default=1, ge=1)
    bbox: Box | None = None


class KbTripleInfo(CreateKbTriple):
    id: UUID
    age_edge_id: str | None
    review_status: ReviewStatus
    reviewed_by_id: UUID | None
    version: int


class CreateKbGlossaryTerm(Schema):
    canonical_name: TermName
    aliases: list[TermName] = Field(default_factory=list)
    category: Annotated[str, Field(min_length=1, max_length=32)]
    unit: Annotated[str, Field(max_length=64)] = ""
    description: str = ""
    review_status: ReviewStatus = "approved"


class KbGlossaryTermInfo(CreateKbGlossaryTerm):
    id: UUID
    updated_by_id: UUID | None


class KbConflictInfo(Schema):
    id: UUID
    metric_key: str
    subject_name: str
    predicate: str
    triple_a_id: UUID
    triple_b_id: UUID
    value_a: str
    value_b: str
    severity: str
    resolution_status: str
    resolution_note: str
    resolved_by_id: UUID | None
    resolved_at: datetime | None


class KbKnowledgeVersionInfo(Schema):
    id: UUID
    entity_type: str
    entity_id: UUID
    version_no: int
    snapshot: dict[str, Any]
    change_reason: str
    changed_by_id: UUID | None
    created_at: datetime


class ParseDispatchResponse(Schema):
    document_id: UUID
    celery_task_id: str


class ReviewDocument(Schema):
    review_status: ReviewStatus
    change_reason: Reason = ""


class PatchFields(Schema):
    change_reason: Reason = ""

    @model_validator(mode="after")
    def validate_changes(self) -> Self:
        fields = self.model_fields_set - {"change_reason"}
        if not fields:
            raise ValueError("Supply a field to update")
        for key in fields - {"bbox", "latex_content", "metric_value", "metric_unit"}:
            if getattr(self, key) is None:
                raise ValueError(f"{key} cannot be null")
        return self


class UpdateKbChunk(PatchFields):
    content: str | None = None
    latex_content: str | None = None
    structured_data: dict[str, Any] | None = None
    section_path: Annotated[str, Field(max_length=512)] | None = None


class ReviewTriple(PatchFields):
    subject_name: Name | None = None
    subject_type: Vertex | None = None
    object_name: Name | None = None
    object_type: Vertex | None = None
    predicate: Edge | None = None
    metric_value: TermName | None = None
    metric_unit: Annotated[str, Field(max_length=64)] | None = None
    condition: Reason | None = None
    confidence: Annotated[float, Field(ge=0, le=1)] | None = None
    page_no: Annotated[int, Field(ge=1)] | None = None
    bbox: Box | None = None
    review_status: ReviewStatus | None = None


class UpdateKbGlossaryTerm(PatchFields):
    canonical_name: TermName | None = None
    aliases: list[TermName] | None = None
    category: Annotated[str, Field(min_length=1, max_length=32)] | None = None
    unit: Annotated[str, Field(max_length=64)] | None = None
    description: str | None = None
    review_status: ReviewStatus | None = None


class ResolveKbConflict(Schema):
    resolution_status: Literal["resolved", "dismissed"]
    resolution_note: str
