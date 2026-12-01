import pytest
from pydantic import BaseModel, ValidationError
from shared_py.export_openapi import build_openapi_documents
from shared_py.schemas.docx import (
    DocxApplyOpsRequest,
    DocxApplyOpsResponse,
    DocxExportRequest,
    DocxExportResponse,
    DocxInspectRequest,
    DocxInspectResponse,
)


def test_collab_openapi_exports_stream_and_sidecar_contracts() -> None:
    documents = build_openapi_documents()
    schemas = documents["collab"]["components"]["schemas"]

    assert {
        "HealthResponse",
        "TodoItem",
        "CollabAgentState",
        "AgentMode",
        "CitationItem",
        "ReviewFinding",
        "StreamMessage",
        "StreamInterrupt",
        "StreamThreadRun",
        "ReviewDecision",
        "InterruptPayload",
        "DocOp",
        "CanonicalParagraph",
        "DocxInspectRequest",
        "DocxInspectResponse",
        "DocxApplyOpsRequest",
        "DocxApplyOpsResponse",
        "DocxExportRequest",
        "DocxExportResponse",
    } <= schemas.keys()
    for mode in schemas["DocxApplyOpsRequest"]["oneOf"]:
        assert mode["properties"]["ops"]["items"] == {
            "$ref": "#/components/schemas/DocOp"
        }
    assert schemas["DocOp"]["discriminator"] == {
        "propertyName": "op",
        "mapping": {
            "replace_paragraph": "#/components/schemas/ReplaceParagraphOp",
            "insert_paragraph": "#/components/schemas/InsertParagraphOp",
            "delete_paragraph": "#/components/schemas/DeleteParagraphOp",
            "add_comment": "#/components/schemas/AddCommentOp",
        },
    }
    kb = documents["kb"]["components"]["schemas"]
    assert {
        "HealthResponse",
        "LoginRequest",
        "RegisterRequest",
        "ChangePasswordRequest",
        "AuditInfo",
        "ErrorInfo",
        "KbRole",
    } <= kb.keys()
    assert "WorkspaceInfo" not in kb
    for document in documents.values():
        password = document["components"]["schemas"]["RegisterRequest"]["properties"][
            "password"
        ]
        assert (password["minLength"], password["maxLength"]) == (10, 64)


def test_export_initializes_no_network_or_disk_logging(tmp_path, monkeypatch):
    import os
    import subprocess
    import sys

    monkeypatch.setenv("LOG_DIR", str(tmp_path / "logs"))
    # Exercise cold imports as well as both application factories.
    script = """
import sys
def offline(event, args):
    if event in {"socket.connect", "socket.getaddrinfo"}:
        raise AssertionError(f"Network operation during export: {event}")
sys.addaudithook(offline)
from shared_py.export_openapi import build_openapi_documents
assert set(build_openapi_documents()) == {"collab", "kb"}
"""
    subprocess.run(
        [sys.executable, "-c", script], cwd=tmp_path, env=os.environ.copy(), check=True
    )
    assert not list(tmp_path.iterdir())


def test_docx_review_contracts_export_structure_and_replay_metadata():
    schemas = build_openapi_documents()["collab"]["components"]["schemas"]
    inspect_properties = schemas["DocxInspectResponse"]["properties"]
    for field, schema in (
        ("sections", "CanonicalSection"),
        ("tables", "CanonicalTable"),
        ("equations", "CanonicalEquation"),
        ("revisions", "CanonicalRevision"),
        ("comments", "CanonicalComment"),
    ):
        assert inspect_properties[field]["items"] == {
            "$ref": f"#/components/schemas/{schema}"
        }
    assert DocxInspectResponse(paragraphs=[]).revisions == []
    request = DocxApplyOpsRequest(docx_base64="", ops=[])
    assert request.track_changes is True
    assert request.author is None
    assert request.applied_op_ids == []
    response = DocxApplyOpsResponse(docx_base64="", applied_op_ids=[])
    assert response.skipped_ops == response.added_comments == []
    assert response.reassigned_para_ids == {}
    for mode in schemas["DocxApplyOpsRequest"]["oneOf"]:
        assert mode["properties"]["track_changes"]["default"] is True
    for mode in schemas["DocxApplyOpsResponse"]["oneOf"]:
        assert mode["properties"]["skipped_ops"]["items"] == {
            "$ref": "#/components/schemas/DocxSkippedOp"
        }
        assert mode["properties"]["added_comments"]["items"] == {
            "$ref": "#/components/schemas/DocxAppliedComment"
        }


@pytest.mark.parametrize(
    ("model", "fields"),
    [
        (DocxInspectRequest, {}),
        (DocxApplyOpsRequest, {"ops": []}),
        (DocxExportRequest, {}),
    ],
)
def test_docx_source_contracts(
    model: type[BaseModel], fields: dict[str, object]
) -> None:
    schema = model.model_json_schema()
    inline, storage = schema["oneOf"]
    assert "docx_base64" in inline["required"]
    assert inline["properties"]["storage_key"] == {"type": "null"}
    assert "storage_key" in storage["required"]
    assert storage["properties"]["docx_base64"] == {"type": "null"}

    model.model_validate({**fields, "docx_base64": "DOCX"})
    model.model_validate({**fields, "storage_key": "workspace/doc.docx"})
    with pytest.raises(ValidationError):
        model.model_validate(fields)
    with pytest.raises(ValidationError):
        model.model_validate(
            {**fields, "docx_base64": "DOCX", "storage_key": "workspace/doc.docx"}
        )


@pytest.mark.parametrize(
    ("model", "fields"),
    [(DocxApplyOpsResponse, {"applied_op_ids": []}), (DocxExportResponse, {})],
)
def test_docx_output_contracts(
    model: type[BaseModel], fields: dict[str, object]
) -> None:
    schema = model.model_json_schema()
    inline, storage = schema["oneOf"]
    assert "docx_base64" in inline["required"]
    assert {"storage_key", "sha256", "size_bytes"} <= set(storage["required"])
    stored = {"storage_key": "workspace/doc.docx", "sha256": "a" * 64, "size_bytes": 5}
    model.model_validate({**fields, "docx_base64": "DOCX"})
    model.model_validate({**fields, **stored})
    model.model_validate({**fields, **stored, "docx_base64": "DOCX"})
    with pytest.raises(ValidationError):
        model.model_validate(fields)
    with pytest.raises(ValidationError):
        model.model_validate(
            {**fields, "docx_base64": "DOCX", "storage_key": "workspace/doc.docx"}
        )


def test_kb_openapi_exports_embedding_review_contracts():
    document = build_openapi_documents()["kb"]
    for method, path, operation_id, schema in (
        ("post", "/chunks/{chunk_id}/reembed", "reembedKbChunk", "KbDocumentChunkInfo"),
        (
            "post",
            "/documents/{doc_id}/reembed",
            "reembedKbDocument",
            "ReembedDocumentResponse",
        ),
        ("get", "/embedding-space", "getKbEmbeddingSpace", "KbEmbeddingSpaceSummary"),
    ):
        operation = document["paths"][f"/api/v1/kb{path}"][method]
        assert operation["operationId"] == operation_id
        assert operation["responses"]["200"]["content"]["application/json"][
            "schema"
        ] == {"$ref": f"#/components/schemas/{schema}"}

    response = document["components"]["schemas"]["ReembedDocumentResponse"]
    assert set(response["required"]) == {
        "document_id",
        "embedded_count",
        "skipped_empty_count",
        "embedding_model",
    }
