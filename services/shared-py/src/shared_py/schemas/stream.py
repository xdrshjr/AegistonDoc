from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field

from .docx import DocOp

type AgentMode = Literal["planner", "research", "drafting", "review", "chat"]
type CommitMode = Literal["live_preview", "sidecar_commit"]
type ReviewDimension = Literal["language", "logic", "fact"]
type ReviewCategory = Literal["language", "logic", "fact", "drafting"]
type ReviewSeverity = Literal["low", "medium", "high"]
type ClaimVerdict = Literal[
    "supported", "contradicted", "conflicting_sources", "insufficient_evidence"
]


class TodoItem(BaseModel):
    id: str
    title: str
    status: Literal["pending", "in_progress", "completed", "cancelled"]


class InterruptPayload(BaseModel):
    kind: Literal["outline_confirm", "section_review", "tool_approval"]
    title: str
    summary: str
    outline_markdown: str | None = None
    options: list[str] = Field(default_factory=list)


class StreamInterrupt(BaseModel):
    id: str
    value: InterruptPayload


class CitationItem(BaseModel):
    index: int
    chunk_id: UUID
    document_id: UUID
    document_title: str
    page_no: int
    bbox: list[float] | None = None
    section_path: str = ""
    quote: str
    latex_content: str | None = None


class ReviewFinding(BaseModel):
    dimension: ReviewDimension
    severity: ReviewSeverity
    para_id: str
    reason: str
    suggestion: str | None = None
    doc_op: DocOp | None = None
    verdict: ClaimVerdict | None = None
    citations: list[CitationItem] = Field(default_factory=list)


class StreamMessage(BaseModel):
    id: str | None = None
    type: Literal["human", "ai"]
    content: str | list[str | dict[str, Any]]


class CollabAgentState(BaseModel):
    messages: list[StreamMessage] = Field(default_factory=list)
    todos: list[TodoItem] = Field(default_factory=list)
    active_doc_id: str | None = None
    agent_mode: AgentMode = "chat"
    outline_confirmed: bool = False
    outline_markdown: str | None = None
    interrupt: InterruptPayload | None = None
    graph_interrupts: list[StreamInterrupt] | None = Field(
        default_factory=lambda: None,
        alias="__interrupt__",
        exclude_if=lambda value: value is None,
    )
    pending_doc_ops: list[DocOp] = Field(default_factory=list)
    review_findings: list[ReviewFinding] = Field(default_factory=list)
    citations: list[CitationItem] = Field(default_factory=list)
    research_notes: str | None = None
    kb_degraded_reason: str | None = None


OutlineText = Annotated[str, Field(min_length=1, max_length=100_000, pattern=r"\S")]
