from typing import Annotated, Literal

from pydantic import BaseModel, Field


class ReplaceParagraphOp(BaseModel):
    op: Literal["replace_paragraph"]
    op_id: str
    para_id: str
    text: str


class InsertParagraphOp(BaseModel):
    """Insert a paragraph before or after the anchor identified by para_id."""

    op: Literal["insert_paragraph"]
    op_id: str
    para_id: str
    position: Literal["before", "after"]
    text: str


class DeleteParagraphOp(BaseModel):
    op: Literal["delete_paragraph"]
    op_id: str
    para_id: str


class AddCommentOp(BaseModel):
    """Attach a comment to the paragraph identified by para_id."""

    op: Literal["add_comment"]
    op_id: str
    para_id: str
    text: str


type DocOp = Annotated[
    ReplaceParagraphOp | InsertParagraphOp | DeleteParagraphOp | AddCommentOp,
    Field(discriminator="op"),
]


class CanonicalParagraph(BaseModel):
    para_id: str = Field(description="Document paragraph identity from w14:paraId.")
    text: str = Field(
        description="Current paragraph text with pending changes projected as accepted."
    )
    style_id: str | None = None
    heading_level: int | None = Field(default=None, ge=1, le=9)
    section_path: list[str] = Field(
        default_factory=list,
        description="Heading paragraph IDs in the main outline, outermost first.",
    )
    table_id: str | None = None
    math_anchors: list[str] = Field(
        default_factory=list, description="Equation IDs in paragraph order."
    )


class CanonicalSection(BaseModel):
    para_id: str
    title: str
    level: int = Field(ge=1, le=9)
    parent_para_id: str | None = None


class CanonicalTable(BaseModel):
    table_id: str
    para_ids: list[str] = Field(
        description="Paragraphs directly owned by this table, in reading order."
    )
    parent_table_id: str | None = None


class CanonicalEquation(BaseModel):
    equation_id: str
    para_id: str
    kind: Literal["inline", "display"]


class CanonicalRevision(BaseModel):
    revision_ids: list[str] = Field(
        description="OOXML w:id values covered by this review decision."
    )
    kind: Literal[
        "insert",
        "delete",
        "replace",
        "moveFrom",
        "moveTo",
        "format",
        "paragraphMark",
        "structural",
    ]
    mark_direction: Literal["insert", "delete", "moveFrom", "moveTo"] | None = None
    author: str
    date: str | None = None
    para_ids: list[str]


class CanonicalComment(BaseModel):
    comment_id: str
    author: str
    text: str
    date: str | None = None
    start_para_id: str | None = None
    end_para_id: str | None = None
    parent_comment_id: str | None = None
    resolved: bool


class DocxInspectRequest(BaseModel):
    docx_base64: str


class DocxInspectResponse(BaseModel):
    paragraphs: list[CanonicalParagraph]
    sections: list[CanonicalSection] = Field(default_factory=list)
    tables: list[CanonicalTable] = Field(default_factory=list)
    equations: list[CanonicalEquation] = Field(default_factory=list)
    revisions: list[CanonicalRevision] = Field(default_factory=list)
    comments: list[CanonicalComment] = Field(default_factory=list)


class DocxApplyOpsRequest(BaseModel):
    docx_base64: str
    ops: list[DocOp]
    author: str | None = None
    track_changes: bool = True
    applied_op_ids: list[str] = Field(
        default_factory=list,
        description="Previously applied IDs for this version of the document, to suppress on replay.",
    )


class DocxSkippedOp(BaseModel):
    op_id: str
    reason: str
    message: str | None = None


class DocxAppliedComment(BaseModel):
    op_id: str
    comment_id: str


class DocxApplyOpsResponse(BaseModel):
    docx_base64: str
    applied_op_ids: list[str] = Field(description="IDs newly applied in this batch.")
    skipped_op_ids: list[str] = Field(
        default_factory=list,
        description="One entry per skipped occurrence, in input order.",
    )
    skipped_ops: list[DocxSkippedOp] = Field(default_factory=list)
    added_comments: list[DocxAppliedComment] = Field(default_factory=list)
    reassigned_para_ids: dict[str, str] = Field(
        default_factory=dict,
        description="Original paragraph ID to its current ID when a leading insertion split the anchor.",
    )


class DocxExportRequest(BaseModel):
    docx_base64: str


class DocxExportResponse(BaseModel):
    docx_base64: str
