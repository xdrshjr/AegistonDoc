import type {
  AutomationHandle,
  AutomationHost,
  AutomationOperation,
} from "@docx-editor.dev/core/automation"
import {
  bodyStoryRoot,
  ooxmlTreesEqual,
  paraIdOf,
  parentNodeOf,
  readOoxmlPackage,
  storyParagraphs,
} from "@docx-editor.dev/core/store"
import type { DocOp, DocxApplyOpsRequest, DocxApplyOpsResponse } from "@workspace/api-client/collab"
import {
  readBatch,
  readParagraphs,
  saveDocx,
  valueOf,
  withHost,
  type DocxBytes,
  type DocxTarget,
} from "./host"

export interface ApplyDocOpsOptions extends Pick<DocxApplyOpsRequest, "author" | "track_changes"> {
  /** Pass the IDs committed with the target document when replaying across calls. */
  applied_op_ids?: readonly string[]
}

export type ApplyDocOpsResult = Required<
  Pick<
    DocxApplyOpsResponse,
    "applied_op_ids" | "skipped_op_ids" | "skipped_ops" | "added_comments" | "reassigned_para_ids"
  >
>

function equivalentPreviousSiblingId(host: AutomationHost, id: string): string | null {
  if (!host.capabilities.save) return null
  const saved = host.save()
  if (!saved.ok) return null
  const loaded = readOoxmlPackage(saved.bytes)
  if (!loaded.ok) return null
  const pkg = loaded.package
  const part = pkg.parts.get(pkg.mainDocumentPart)
  const body = part && bodyStoryRoot(part)
  if (!part || !body) return null
  const paragraph = storyParagraphs(body).find((node) => paraIdOf(node) === id)
  if (paragraph?.kind !== "paragraph") return null
  const parent = parentNodeOf(part, paragraph.id)
  if (!parent) return null
  const previous =
    parent.children[parent.children.findIndex((node) => node.id === paragraph.id) - 1]
  if (previous?.kind !== "paragraph") return null
  const before = previous.children.find((node) => node.kind === "paragraphProperties")
  const after = paragraph.children.find((node) => node.kind === "paragraphProperties")
  if (before && after ? !ooxmlTreesEqual(before, after) : before !== after) return null
  return paraIdOf(previous)
}

function writeOperation(
  op: DocOp,
  paragraph: AutomationHandle,
  tracking: boolean,
  author: string,
): AutomationOperation {
  const span = { paragraph }
  switch (op.op) {
    case "replace_paragraph":
      return tracking
        ? { op: "proposeReplacement", span, text: op.text, author }
        : { op: "replaceSpan", span, text: op.text }
    case "insert_paragraph":
      return { op: "insertParagraph", anchor: span, where: op.position, text: op.text }
    case "delete_paragraph":
      return { op: "deleteParagraph", paragraph }
    case "add_comment":
      return { op: "insertComment", span, text: op.text, author, date: new Date().toISOString() }
  }
}

function executeEdit(
  host: AutomationHost,
  operation: AutomationOperation,
  revision: number,
  trackChanges: boolean,
  author: string,
) {
  const operations: AutomationOperation[] = [operation]
  if (operation.op !== "insertComment") {
    const mode = readBatch(host, [{ op: "getChangeTrackingMode" }], revision)
    const wasTracking = valueOf(mode.values[0], "text").text === "TrackMineOnly"
    if (wasTracking || trackChanges) {
      operations.unshift(
        trackChanges
          ? { op: "setChangeTrackingMode", mode: "TrackMineOnly", author }
          : { op: "setChangeTrackingMode", mode: "Off" },
      )
    }
    if (!wasTracking && trackChanges) {
      operations.push({ op: "setChangeTrackingMode", mode: "Off" })
    }
  }
  return host.execute({ operations, expectedRevision: revision })
}

/**
 * Apply operations in input order, with one engine transaction per operation.
 * Persist the returned applied IDs with the document and pass them back on replay.
 * A host already in TrackMineOnly adopts the requested tracking settings for text edits.
 */
export function applyDocOps(
  target: DocxBytes,
  ops: readonly DocOp[],
  options?: ApplyDocOpsOptions,
): ApplyDocOpsResult & { bytes: Uint8Array }
export function applyDocOps(
  target: Exclude<DocxTarget, DocxBytes>,
  ops: readonly DocOp[],
  options?: ApplyDocOpsOptions,
): ApplyDocOpsResult
export function applyDocOps(
  target: DocxTarget,
  ops: readonly DocOp[],
  options?: ApplyDocOpsOptions,
): ApplyDocOpsResult & { bytes?: Uint8Array }
export function applyDocOps(
  target: DocxTarget,
  ops: readonly DocOp[],
  options: ApplyDocOpsOptions = {},
): ApplyDocOpsResult & { bytes?: Uint8Array } {
  return withHost(target, (host, source) => {
    const author = options.author?.trim() || "AegistonDoc"
    const trackChanges = options.track_changes ?? true
    const known = new Set(options.applied_op_ids)
    const seen = new Set<string>()
    const reassigned = new Map<string, string>()
    const result: ApplyDocOpsResult = {
      applied_op_ids: [],
      skipped_op_ids: [],
      skipped_ops: [],
      added_comments: [],
      reassigned_para_ids: {},
    }
    const skip = (op_id: string, reason: string, message?: string) => {
      result.skipped_op_ids.push(op_id)
      result.skipped_ops.push({ op_id, reason, ...(message === undefined ? {} : { message }) })
    }

    let index: ReturnType<typeof readParagraphs> | undefined
    for (const op of ops) {
      if (known.has(op.op_id)) {
        skip(op.op_id, "already_applied")
        continue
      }
      if (seen.has(op.op_id)) {
        skip(op.op_id, "duplicate_op_id")
        continue
      }
      seen.add(op.op_id)

      if (!index || index.revision !== host.revision()) index = readParagraphs(host)
      const { byId, handles, revision } = index
      const currentId = reassigned.get(op.para_id) ?? op.para_id
      const position = byId.get(currentId)
      if (position === undefined) {
        skip(op.op_id, "paragraph_not_found")
        continue
      }
      const paragraph = handles[position]
      const command = writeOperation(op, paragraph, trackChanges, author)
      const execute = (operation: AutomationOperation) =>
        executeEdit(host, operation, revision, trackChanges, author)
      const insertBefore = command.op === "insertParagraph" && command.where === "before"
      // The engine keeps the left paragraph's OOXML ID when it splits. Insert after
      // an equivalent sibling when possible so the target keeps its own ID and formatting.
      let effectiveCommand = command
      if (insertBefore) {
        const siblingId = equivalentPreviousSiblingId(host, currentId)
        const sibling = siblingId === null ? undefined : byId.get(siblingId)
        if (sibling !== undefined) {
          effectiveCommand = { ...command, anchor: { paragraph: handles[sibling] }, where: "after" }
        }
      }
      let response = execute(effectiveCommand)
      let splitAnchor = insertBefore && effectiveCommand === command
      if (!response.ok && !response.changed && effectiveCommand !== command) {
        response = execute(command)
        splitAnchor = true
      }

      // Word keeps the final paragraph mark in each container. To delete the last
      // paragraph, strike the preceding mark and the target text as one revision.
      const failure = response.results.find((result) => result.status === "error")
      if (
        trackChanges &&
        command.op === "deleteParagraph" &&
        failure?.error.code === "unsupported-capability" &&
        failure.error.detail === "paragraph"
      ) {
        if (position > 0) {
          response = execute({
            op: "proposeDeletion",
            span: {
              start: { paragraph: handles[position - 1], at: "end" },
              end: { paragraph, at: "end" },
            },
            author,
          })
        }
        // A lone paragraph in the body or a table cell must keep its mark.
        // Only strike its text when the preceding handle belongs to another container.
        const isolated =
          position === 0 ||
          response.results.some(
            (result) =>
              result.status === "error" &&
              result.error.code === "unsupported-content" &&
              result.error.message === "tracked ranges require adjacent sibling paragraphs",
          )
        if (isolated && !response.changed) {
          const span = { paragraph }
          const text = readBatch(
            host,
            [{ op: "getReviewedText", span, version: "current" }],
            revision,
          )
          if (valueOf(text.values[0], "text").text.length > 0) {
            response = execute({ op: "proposeDeletion", span, author })
          }
        }
      }
      if (!response.ok) {
        const failed = response.results.find((result) => result.status === "error")
        skip(op.op_id, failed?.error.code ?? "transaction-refused", failed?.error.message)
        continue
      }

      result.applied_op_ids.push(op.op_id)
      if (splitAnchor) {
        // The original handle follows the target text onto the trailing paragraph.
        const id = readBatch(host, [{ op: "getParagraphId", paragraph }])
        const newId = valueOf(id.values[0], "text").text
        if (newId !== currentId) reassigned.set(op.para_id, newId)
      }
      if (op.op === "add_comment") {
        const comment = valueOf(
          response.results[0].status === "ok" ? response.results[0].value : undefined,
          "handle",
        ).handle
        const id = readBatch(host, [{ op: "getCommentId", comment }])
        result.added_comments.push({
          op_id: op.op_id,
          comment_id: valueOf(id.values[0], "text").text,
        })
      }

      if (op.op === "insert_paragraph" || op.op === "delete_paragraph") index = undefined
      else index.revision = response.revision
    }
    result.reassigned_para_ids = Object.fromEntries(reassigned)
    return source
      ? { ...result, bytes: result.applied_op_ids.length ? saveDocx(host) : new Uint8Array(source) }
      : result
  })
}
