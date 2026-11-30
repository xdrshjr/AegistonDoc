from shared_py.export_openapi import build_openapi_documents


def test_collab_openapi_exports_stream_and_sidecar_contracts() -> None:
    documents = build_openapi_documents()
    schemas = documents["collab"]["components"]["schemas"]

    assert {
        "HealthResponse",
        "TodoItem",
        "CollabAgentState",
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
    assert schemas["DocxApplyOpsRequest"]["properties"]["ops"]["items"] == {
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
