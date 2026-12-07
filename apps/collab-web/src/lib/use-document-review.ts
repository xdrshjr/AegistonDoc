import { useEffect, useEffectEvent, useRef, useState } from "react"
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { inspectDocument, type CanonicalDocument } from "@workspace/docx-agent-bridge"
import {
  recordReviewDecision,
  type DocOp,
  type ReviewDecision,
  type ReviewFinding,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { useAction } from "@workspace/ui/workbench/common"
import { documentOptions, readSession, writeSession, type WorkspaceOptions } from "./collab-api"
import {
  applyTrackedOp,
  decideComment,
  decideRevision,
  findRevision,
  type AppliedOperation,
} from "./document-review"

export type ReviewTarget =
  | { kind: "revision"; value: CanonicalDocument["revisions"][number] }
  | { kind: "comment"; value: CanonicalDocument["comments"][number] }
  | { kind: "finding"; value: ReviewFinding }
  | { kind: "op"; value: DocOp }

const noCandidates: DocOp[] = []

function loadApplied(key: string, version: number): Map<string, AppliedOperation> {
  try {
    const stored = JSON.parse(readSession(key) ?? "null") as {
      version: number
      ops: [string, AppliedOperation][]
    } | null
    return stored?.version === version ? new Map(stored.ops) : new Map()
  } catch {
    return new Map()
  }
}

async function findingId(threadId: string | undefined, key: string) {
  const content = new TextEncoder().encode(JSON.stringify([threadId, key]))
  if (crypto.subtle) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", content))
    return `finding:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
  }
  // An audit identifier also has to work on HTTP installations without SubtleCrypto.
  let hash = 14695981039346656037n
  for (const byte of content) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n)
  return `finding:${hash.toString(16)}`
}

export function useDocumentReview({
  editor,
  options,
  docId,
  threadId,
  appliedKey,
  version,
  canEdit,
  busy,
  visible,
  candidates = noCandidates,
  markDirty,
  notify,
}: {
  editor: DocxEditorInstance | null
  options: WorkspaceOptions
  docId: string
  threadId?: string
  appliedKey: string
  version: number
  canEdit: boolean
  busy: boolean
  visible: boolean
  candidates?: DocOp[]
  markDirty: () => void
  notify: (message: string) => void
}) {
  const { store } = useAuthClient()
  const workspaceId = options.headers["X-Workspace-ID"]
  const action = useAction()
  const [applied, setApplied] = useState(() => loadApplied(appliedKey, version))
  const [ignored, setIgnored] = useState(new Set<string>())
  const [decided, setDecided] = useState(new Set<string>())
  const [snapshot, setSnapshot] = useState<CanonicalDocument>()
  const [inspectionError, setInspectionError] = useState<unknown>(null)
  const [applyError, setApplyError] = useState<unknown>(null)
  const [unsent, setUnsent] = useState(false)
  const blocked = useRef(new Set<string>())
  const pendingAudit = useRef(new Map<string, ReviewDecision[]>())

  function inspect() {
    if (!editor) return
    try {
      setSnapshot(inspectDocument(editor))
      setInspectionError(null)
    } catch (error) {
      setInspectionError(error)
    }
  }

  const doInspect = useEffectEvent(inspect)
  useEffect(() => {
    if (!editor || !visible) return
    let timer = setTimeout(doInspect, 0)
    const unsubscribe = editor.on("change", () => {
      clearTimeout(timer)
      timer = setTimeout(doInspect, 160)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
    }
  }, [editor, visible])

  function mayWrite() {
    const current = store.getState()
    const role = current.user?.workspaces?.find(({ id }) => id === workspaceId)?.ws_role
    return (
      current.currentWorkspaceId === workspaceId && (role === "ws_owner" || role === "ws_editor")
    )
  }

  function apply(editor: DocxEditorInstance, op: DocOp, entries: Map<string, AppliedOperation>) {
    let paraId = op.para_id
    for (const entry of entries.values()) paraId = entry.reassignedParaIds?.[paraId] ?? paraId
    const result = applyTrackedOp(editor, { ...op, para_id: paraId })
    entries.set(op.op_id, result)
    markDirty()
    return result
  }

  const applyLive = useEffectEvent(() => {
    if (!editor || !canEdit || !mayWrite() || busy || action.busy) return
    const next = new Map(applied)
    let failure: unknown
    for (const op of candidates) {
      if (next.has(op.op_id) || ignored.has(op.op_id) || blocked.current.has(op.op_id)) continue
      try {
        apply(editor, op, next)
      } catch (error) {
        blocked.current.add(op.op_id)
        failure = error
      }
    }
    if (next.size !== applied.size) setApplied(next)
    if (failure) setApplyError(failure)
  })
  useEffect(() => {
    if (!editor || !canEdit || !candidates.length || busy || action.busy) return
    const timer = setTimeout(applyLive, 0)
    return () => clearTimeout(timer)
  }, [editor, canEdit, candidates, busy, action.busy])

  async function flushAudit() {
    for (const [key, records] of pendingAudit.current) {
      while (records.length) {
        if (!mayWrite()) throw new Error("写入权限已变更")
        await recordReviewDecision({ ...documentOptions(options, docId), body: records[0] })
        records.shift()
      }
      pendingAudit.current.delete(key)
    }
    setUnsent(false)
  }

  function decide(
    target: ReviewTarget,
    key: string,
    decision: ReviewDecision["decision"],
    note: string,
  ) {
    if (!editor || !canEdit || busy || !mayWrite() || decided.has(key)) return
    void action.run(async () => {
      const record = { decision, preference_note: note.trim() || undefined }
      let entries: ReviewDecision[]
      if (target.kind === "revision") {
        const item = findRevision(editor, target.value)
        if (!item || item.readOnly) throw new Error("此修订无法处理或已变化")
        decideRevision(editor, [item.key], decision)
        entries = target.value.revision_ids.map((revision_id) => ({
          ...record,
          revision_id,
          category: "drafting",
        }))
        markDirty()
      } else if (target.kind === "comment") {
        decideComment(editor, target.value.comment_id, decision)
        entries = [{ ...record, op_id: `comment:${target.value.comment_id}`, category: "drafting" }]
        markDirty()
      } else {
        const finding = target.kind === "finding" ? target.value : undefined
        const op = target.kind === "op" ? target.value : finding?.doc_op
        const opId = op?.op_id ?? (await findingId(threadId, key))
        if (op) {
          const existing = applied.get(opId)
          if (!existing && decision === "accept") {
            const next = new Map(applied)
            blocked.current.delete(opId)
            apply(editor, op, next)
            setApplied(next)
            setApplyError(null)
          } else if (existing) {
            const ids = new Set(existing.revisionIds)
            const items = editor.getReviewItems({ placement: false, pairReplacements: false })
            const placements = items.filter(
              (item) =>
                item.kind === "revision" && item.item.addresses.some(({ id }) => ids.has(id)),
            )
            if (placements.length) {
              decideRevision(
                editor,
                placements.map(({ key }) => key),
                decision,
              )
              markDirty()
            }
            const commentId = existing.commentId
            if (
              commentId &&
              items.some((item) => item.kind === "comment" && item.id === commentId)
            ) {
              decideComment(editor, commentId, decision)
              markDirty()
            }
          } else {
            setIgnored((current) => new Set([...current, opId]))
            setApplyError(null)
          }
        }
        entries = [
          {
            ...record,
            op_id: opId,
            category: finding?.dimension ?? "drafting",
            rationale: finding?.reason,
          },
        ]
      }
      pendingAudit.current.set(key, entries)
      setUnsent(true)
      setDecided((current) => new Set([...current, key]))
      inspect()
      await flushAudit()
      notify(decision === "accept" ? "已采纳并记录" : "已忽略并记录")
    })
  }

  return {
    snapshot,
    decided,
    unapplied: candidates.filter(({ op_id }) => !applied.has(op_id) && !ignored.has(op_id)),
    error: action.error ?? applyError ?? inspectionError,
    unsent,
    busy: action.busy,
    retry: () =>
      void action.run(async () => {
        await flushAudit()
        notify("审阅决定已记录")
      }),
    decide,
    resetVersion(nextVersion: number) {
      setApplied(loadApplied(appliedKey, nextVersion))
      setSnapshot(undefined)
      setApplyError(null)
      blocked.current.clear()
    },
    persistVersion(nextVersion: number) {
      writeSession(appliedKey, JSON.stringify({ version: nextVersion, ops: [...applied] }))
    },
  }
}
