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
