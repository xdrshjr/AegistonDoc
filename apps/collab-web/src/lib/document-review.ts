import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import type { AutomationHandle, AutomationOperation } from "@docx-editor.dev/core/automation"
import { adaptEditor, applyDocOps } from "@workspace/docx-agent-bridge"
import type { CanonicalRevision, DocOp, ReviewDecision } from "@workspace/api-client/collab"

export type AppliedOperation = {
  revisionIds: string[]
  commentId?: string
  reassignedParaIds?: Record<string, string>
}

function revisionPlacements(editor: DocxEditorInstance) {
  return editor
    .getReviewItems({ placement: false, pairReplacements: false })
    .filter((item) => item.kind === "revision")
}

export function findRevision(editor: DocxEditorInstance, revision: CanonicalRevision) {
  return revisionPlacements(editor).find((item) => {
    const ids = new Set(item.item.addresses.map(({ id }) => id))
    return (
      item.revisionKind === revision.kind &&
      item.author === revision.author &&
      ids.size === revision.revision_ids.length &&
      revision.revision_ids.every((id) => ids.has(id))
    )
  })
}

export function applyTrackedOp(editor: DocxEditorInstance, op: DocOp): AppliedOperation {
  const before = new Set(
    revisionPlacements(editor).flatMap((item) => item.item.addresses.map(({ id }) => id)),
  )
  const result = applyDocOps(editor, [op], { author: "AegistonDoc", track_changes: true })
  if (!result.applied_op_ids.includes(op.op_id)) {
    const failure = result.skipped_ops[0]
    throw new Error(`无法应用 ${op.op_id} · ${failure?.message ?? failure?.reason ?? "文档已变更"}`)
  }
  const revisionIds = [
    ...new Set(
      revisionPlacements(editor).flatMap((item) => item.item.addresses.map(({ id }) => id)),
    ),
  ].filter((id) => !before.has(id))
  return {
    revisionIds,
    commentId: result.added_comments[0]?.comment_id,
    reassignedParaIds: result.reassigned_para_ids,
  }
}

export function decideRevision(
  editor: DocxEditorInstance,
  keys: readonly string[],
  decision: ReviewDecision["decision"],
) {
  const host = adaptEditor(editor)
  try {
    const read = host.execute({ operations: keys.map((key) => ({ op: "getRevisions", key })) })
    const handles = new Map<string, AutomationHandle>()
    for (const item of read.results) {
      if (item.status !== "ok" || item.value.kind !== "handles" || !item.value.handles.length)
        throw new Error("修订已变化，请重新定位后再处理")
      for (const handle of item.value.handles) handles.set(JSON.stringify(handle), handle)
    }
    const op = decision === "accept" ? "acceptRevision" : "rejectRevision"
    const operations: AutomationOperation[] = [...handles.values()].map((revision) => ({
      op,
      revision,
    }))
    const result = host.execute({ operations, expectedRevision: read.revision })
    const failure = result.results.find((item) => item.status === "error")
    if (!result.ok) throw new Error(failure?.error.message ?? "无法处理此修订")
  } finally {
    host.dispose()
  }
}

export function decideComment(
  editor: DocxEditorInstance,
  id: string,
  decision: ReviewDecision["decision"],
) {
  const key = `comment-${id}`
  const result =
    decision === "accept" ? editor.setCommentResolved(key, true) : editor.deleteReviewItem(key)
  if (!result.ok) throw new Error("无法处理此批注")
}
