import {
  zCollabAgentState,
  zDocOp,
  zDocxApplyOpsRequest,
  zDocxApplyOpsResponse,
  zDocxExportRequest,
  zDocxExportResponse,
  zDocxInspectRequest,
  zDocxInspectResponse,
} from "@workspace/api-client/collab/zod"
import { describe, expect, it } from "vitest"

describe("generated CollabAgentState schema", () => {
  it("accepts the current document and todo progress", () => {
    const state = {
      active_doc_id: "doc-1",
      outline_confirmed: true,
      todos: [{ id: "todo-1", title: "Draft the introduction", status: "in_progress" }],
    }

    expect(zCollabAgentState.parse(state)).toEqual({
      ...state,
      agent_mode: "chat",
      interrupt: null,
      outline_markdown: null,
      research_notes: null,
      kb_degraded_reason: null,
    })
  })

  it("validates review operations and SDK interrupts", () => {
    const op = { op: "add_comment", op_id: "op-1", para_id: "para-1", text: "Check the source" }
    const interrupt = { kind: "outline_confirm", title: "Confirm", summary: "Outline ready" }
    const state = {
      agent_mode: "review",
      pending_doc_ops: [op],
      review_findings: [
        {
          dimension: "fact",
          severity: "high",
          para_id: "para-1",
          reason: "The reported value differs",
          doc_op: op,
          verdict: "contradicted",
        },
      ],
      interrupt,
      __interrupt__: [{ id: "interrupt-1", value: interrupt }],
    }
    expect(zCollabAgentState.parse(state)).toMatchObject(state)
    expect(zCollabAgentState.safeParse({ ...state, agent_mode: "unknown" }).success).toBe(false)
  })

  it("rejects an unknown todo status", () => {
    const state = {
      todos: [{ id: "todo-1", title: "Draft the introduction", status: "done" }],
    }

    expect(zCollabAgentState.safeParse(state).success).toBe(false)
  })
})

describe("generated DocOp schema", () => {
  const target = { op_id: "op-1", para_id: "para-1" }

  it.each([
    { ...target, op: "replace_paragraph", text: "Revised text" },
    { ...target, op: "insert_paragraph", position: "after", text: "New paragraph" },
    { ...target, op: "delete_paragraph" },
    { ...target, op: "add_comment", text: "Cite a source" },
  ])("accepts $op", (operation) => {
    expect(zDocOp.parse(operation)).toEqual(operation)
  })

  it("rejects unknown operations and missing variant fields", () => {
    expect(zDocOp.safeParse({ ...target, op: "rename_document" }).success).toBe(false)
    expect(zDocOp.safeParse({ ...target, op: "replace_paragraph" }).success).toBe(false)
    expect(
      zDocOp.safeParse({ ...target, op: "insert_paragraph", position: "over", text: "Text" })
        .success,
    ).toBe(false)
  })
})

describe("generated DOCX sidecar schemas", () => {
  it("validates canonical outline, table and equation anchors", () => {
    const snapshot = {
      paragraphs: [{ para_id: "p1", text: "Methods", heading_level: 1, section_path: ["p1"] }],
      sections: [{ para_id: "p1", title: "Methods", level: 1 }],
      tables: [{ table_id: "table:p2", para_ids: ["p2"] }],
      equations: [{ equation_id: "equation:p2:1", para_id: "p2", kind: "display" }],
      revisions: [{ revision_ids: ["3"], kind: "delete", author: "Reviewer", para_ids: ["p2"] }],
      comments: [{ comment_id: "4", text: "Check units", author: "Reviewer", resolved: false }],
    }
    expect(zDocxInspectResponse.parse(snapshot)).toMatchObject(snapshot)
    expect(
      zDocxInspectResponse.safeParse({
        ...snapshot,
        sections: [{ ...snapshot.sections[0], level: 0 }],
      }).success,
    ).toBe(false)
  })

  it("accepts legacy payloads and validates explicit tracking and replay metadata", () => {
    const minimal = { docx_base64: "DOCX", ops: [] }
    expect(zDocxApplyOpsRequest.safeParse(minimal).success).toBe(true)
    expect(zDocxApplyOpsRequest.safeParse({ ...minimal, track_changes: "false" }).success).toBe(
      false,
    )
    const options = {
      ...minimal,
      author: "Reviewer",
      track_changes: false,
      applied_op_ids: ["op-0"],
    }
    expect(zDocxApplyOpsRequest.parse(options)).toMatchObject(options)
    const response = {
      docx_base64: "DOCX",
      applied_op_ids: ["op-1"],
      skipped_op_ids: ["op-0"],
      skipped_ops: [{ op_id: "op-0", reason: "already_applied", message: null }],
      added_comments: [{ op_id: "op-1", comment_id: "5" }],
      reassigned_para_ids: { p1: "p2" },
    }
    expect(zDocxApplyOpsResponse.parse(response)).toEqual(response)
  })

  it("requires exactly one input source and accepts output options for storage writes", () => {
    for (const [schema, extra] of [
      [zDocxInspectRequest, {}],
      [zDocxApplyOpsRequest, { ops: [], output_storage_key: "docs/revised.docx" }],
      [zDocxExportRequest, { output_storage_key: "docs/export.docx", return_docx_base64: true }],
    ] as const) {
      const inline = { docx_base64: "DOCX" }
      const storage = { storage_key: "docs/original.docx" }
      expect(schema.safeParse({ ...extra, ...inline }).success).toBe(true)
      expect(schema.safeParse({ ...extra, ...storage }).success).toBe(true)
      expect(schema.safeParse({ ...extra, ...inline, ...storage }).success).toBe(false)
      expect(schema.safeParse(extra).success).toBe(false)
    }
  })

  it("requires inline bytes or complete metadata and supports returning both", () => {
    for (const [schema, extra] of [
      [zDocxApplyOpsResponse, { applied_op_ids: [] }],
      [zDocxExportResponse, {}],
    ] as const) {
      const inline = { docx_base64: "DOCX" }
      const metadata = { storage_key: "docs/output.docx", sha256: "a".repeat(64), size_bytes: 4 }
      expect(schema.safeParse({ ...extra, ...inline }).success).toBe(true)
      expect(schema.safeParse({ ...extra, ...metadata }).success).toBe(true)
      expect(schema.safeParse({ ...extra, ...metadata, ...inline }).success).toBe(true)
      expect(
        schema.safeParse({ ...extra, ...inline, storage_key: metadata.storage_key }).success,
      ).toBe(false)
      expect(schema.safeParse({ ...extra, ...metadata, sha256: "wrong" }).success).toBe(false)
      expect(schema.safeParse(extra).success).toBe(false)
    }
  })
})
