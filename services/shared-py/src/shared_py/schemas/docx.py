from typing import Annotated, Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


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


def _docx_modes(
    schema: dict[str, Any],
    inline_required: tuple[str, ...],
    storage_required: tuple[str, ...],
    *,
    storage_allows_inline: bool = False,
) -> None:
    """Publish the same combinations enforced by the model validators."""
    properties = schema.pop("properties")
    required = schema.pop("required", [])
    schema.pop("type")
    variants = []
    for fields, absent in (
        (inline_required, storage_required),
        (storage_required, () if storage_allows_inline else inline_required),
    ):
        variant = properties.copy()
        for name in fields:
            variant[name] = next(
                option
                for option in properties[name]["anyOf"]
                if option != {"type": "null"}
            )
        for name in absent:
            variant[name] = {"type": "null"}
        variants.append(
            {"type": "object", "properties": variant, "required": [*required, *fields]}
        )
    schema["oneOf"] = variants


def _docx_source_schema(schema: dict[str, Any]) -> None:
    _docx_modes(schema, ("docx_base64",), ("storage_key",))


class _DocxSource(BaseModel):
    model_config = ConfigDict(json_schema_extra=_docx_source_schema)

    docx_base64: str | None = None
    storage_key: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def validate_source(self) -> Self:
        if (self.docx_base64 is None) == (self.storage_key is None):
            raise ValueError("Provide exactly one of docx_base64 or storage_key")
        return self


class DocxInspectRequest(_DocxSource):
    """Inspect an inline DOCX or a private storage object."""


class DocxInspectResponse(BaseModel):
    paragraphs: list[CanonicalParagraph]
    sections: list[CanonicalSection] = Field(default_factory=list)
    tables: list[CanonicalTable] = Field(default_factory=list)
    equations: list[CanonicalEquation] = Field(default_factory=list)
    revisions: list[CanonicalRevision] = Field(default_factory=list)
    comments: list[CanonicalComment] = Field(default_factory=list)


class _DocxOutputRequest(_DocxSource):
    output_storage_key: str | None = Field(default=None, min_length=1)
    return_docx_base64: bool = Field(
        default=False,
        description="Include inline bytes when also writing a storage object.",
    )


class DocxApplyOpsRequest(_DocxOutputRequest):
    """Apply operations. A storage source is updated unless an output key is supplied."""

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


_STORED_RESULT = ("storage_key", "sha256", "size_bytes")


def _docx_output_schema(schema: dict[str, Any]) -> None:
    _docx_modes(schema, ("docx_base64",), _STORED_RESULT, storage_allows_inline=True)


class _DocxOutput(BaseModel):
    model_config = ConfigDict(json_schema_extra=_docx_output_schema)

    docx_base64: str | None = None
    storage_key: str | None = Field(default=None, min_length=1)
    sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    size_bytes: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def validate_output(self) -> Self:
        present = [getattr(self, field) is not None for field in _STORED_RESULT]
        if not all(present) and (any(present) or self.docx_base64 is None):
            raise ValueError("Provide docx_base64 or complete storage metadata")
        return self


class DocxApplyOpsResponse(_DocxOutput):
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


class DocxExportRequest(_DocxOutputRequest):
    """Normalize the DOCX and return its bytes unless an output key is supplied."""


class DocxExportResponse(_DocxOutput):
    """Return the normalized DOCX, the stored object metadata, or both."""
