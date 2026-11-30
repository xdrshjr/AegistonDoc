from datetime import datetime
from typing import Annotated, Any, Self
from uuid import UUID

from pydantic import (
    AfterValidator,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from pydantic.json_schema import SkipJsonSchema
from shared_py.auth.schemas import Schema

from .retrieval_schemas import CHANNELS, ChannelName, QueryText

DatasetName = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
]
Description = Annotated[str, Field(max_length=2000)]
Domain = Annotated[str, Field(max_length=64)]
GroundTruth = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)
]


def _clean_tags(tags: list[str]) -> list[str]:
    return list(dict.fromkeys(tag.strip() for tag in tags if tag.strip()))


Tags = Annotated[list[str], Field(max_length=32), AfterValidator(_clean_tags)]


class _EvalPatch(Schema):
    @model_validator(mode="after")
    def reject_null_updates(self) -> Self:
        for name in self.model_fields_set:
            if getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        return self


class CreateEvalDatasetRequest(Schema):
    name: DatasetName
    description: Description = ""
    domain: Domain = "signal_processing"


class UpdateEvalDatasetRequest(_EvalPatch):
    name: DatasetName | SkipJsonSchema[None] = Field(default_factory=lambda: None)
    description: Description | SkipJsonSchema[None] = Field(
        default_factory=lambda: None
    )
    domain: Domain | SkipJsonSchema[None] = Field(default_factory=lambda: None)


class EvalDatasetInfo(Schema):
    id: UUID
    name: str
    description: str
    domain: str
    item_count: int
    latest_run_id: UUID | None
    latest_run_status: str | None
    created_by_id: UUID | None
    created_at: datetime
    updated_at: datetime


class CreateEvalItemRequest(Schema):
    question: QueryText
    ground_truth: GroundTruth
    expected_doc_ids: list[str] = Field(default_factory=list)
    expected_metrics: dict[str, Any] = Field(default_factory=dict)
    tags: Tags = Field(default_factory=list)


class UpdateEvalItemRequest(_EvalPatch):
    question: QueryText | SkipJsonSchema[None] = Field(default_factory=lambda: None)
    ground_truth: GroundTruth | SkipJsonSchema[None] = Field(
        default_factory=lambda: None
    )
    expected_doc_ids: list[str] | SkipJsonSchema[None] = Field(
        default_factory=lambda: None
    )
    expected_metrics: dict[str, Any] | SkipJsonSchema[None] = Field(
        default_factory=lambda: None
    )
    tags: Tags | SkipJsonSchema[None] = Field(default_factory=lambda: None)


class EvalItemInfo(Schema):
    id: UUID
    dataset_id: UUID
    question: str
    ground_truth: str
    expected_doc_ids: list[str]
    expected_metrics: dict[str, Any]
    tags: list[str]
    created_at: datetime


class TriggerEvalRunRequest(Schema):
    top_k: int = Field(default=6, ge=1, le=20)
    channels: list[ChannelName] = Field(
        default_factory=lambda: list(CHANNELS), min_length=1
    )
    use_rerank: bool = True
    approved_only: bool = False
    prefer_ragas: bool = True

    @field_validator("channels")
    @classmethod
    def deduplicate_channels(cls, channels: list[ChannelName]) -> list[ChannelName]:
        return list(dict.fromkeys(channels))


class EvalItemResult(Schema):
    item_id: UUID
    question: str
    answer: str
    recall: float
    precision: float
    faithfulness: float
    citation_traceability: float
    latency_ms: float
    retrieved_doc_ids: list[str]
    matched_expected_doc_ids: list[str]
    citation_count: int
    traceable_citation_count: int
    conflict_count: int
    synthesized_by: str
    tags: list[str] = Field(default_factory=list)


class EvalRunInfo(Schema):
    id: UUID
    dataset_id: UUID
    status: str
    recall: float | None
    precision: float | None
    faithfulness: float | None
    citation_traceability: float | None
    p95_latency_ms: float | None
    item_results: list[EvalItemResult]
    summary: dict[str, Any]
    triggered_by_id: UUID | None
    started_at: datetime | None
    finished_at: datetime | None
    created_at: datetime


class EvalReportExport(Schema):
    run_id: UUID
    dataset_id: UUID
    dataset_name: str
    generated_at: datetime
    metrics: dict[str, float | None]
    markdown: str
    run: EvalRunInfo
