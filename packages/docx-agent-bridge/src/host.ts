import {
  createServerAutomationHost,
  type AutomationHost,
  type AutomationOperation,
  type AutomationValue,
  type ServerAutomationHostOptions,
} from "@docx-editor.dev/core/automation"
import { createBrowserAutomationHost, type DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { ensureEditableDocx } from "./editable-docx"

export type DocxBytes = Uint8Array | ArrayBuffer
export type DocxTarget = DocxBytes | AutomationHost | DocxEditorInstance

/** Borrow the live editor. Dispose the adapter when it is no longer needed. */
export function adaptEditor(editor: DocxEditorInstance): AutomationHost {
  return createBrowserAutomationHost(editor)
}

function isDocxBytes(target: DocxTarget): target is DocxBytes {
  return target instanceof Uint8Array || target instanceof ArrayBuffer
}

export function withHost<T>(
  target: DocxTarget,
  run: (host: AutomationHost, source?: DocxBytes) => T,
  options?: Pick<ServerAutomationHostOptions, "limits">,
): T {
  if (!isDocxBytes(target) && "execute" in target) return run(target)

  let host: AutomationHost
  if (isDocxBytes(target)) {
    const opened = openDocx(target, options)
    if (!opened.ok) throw new Error(`Cannot open DOCX (${opened.reason})`)
    host = opened.host
  } else {
    host = adaptEditor(target)
  }
  try {
    return run(host, isDocxBytes(target) ? target : undefined)
  } finally {
    host.dispose()
  }
}

export function openDocx(input: DocxBytes, options?: Pick<ServerAutomationHostOptions, "limits">) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const opened = createServerAutomationHost(bytes, options)
  if (!opened.ok) return opened

  // A body with paragraphs has a start range. Probe the open host so ordinary
  // documents never go through an extra package read or write.
  const { host } = opened
  const document = host.execute({ operations: [{ op: "getDocument" }] }).results[0]
  if (document.status !== "ok" || document.value?.kind !== "handle") return opened
  const body = host.execute({
    operations: [{ op: "getBody", document: document.value.handle }],
  }).results[0]
  if (body.status !== "ok" || body.value?.kind !== "handle") return opened
  const range = host.execute({
    operations: [{ op: "getRange", span: { body: body.value.handle }, location: "Start" }],
  }).results[0]
  if (range.status !== "error" || range.error.code !== "invalid-offset") return opened

  let repaired: DocxBytes
  try {
    repaired = ensureEditableDocx(bytes, options?.limits)
    if (repaired === bytes) return opened
  } catch (error) {
    host.dispose()
    throw error
  }
  host.dispose()
  return createServerAutomationHost(new Uint8Array(repaired), options)
}

export function saveDocx(host: AutomationHost): Uint8Array {
  const saved = host.save()
  if (!saved.ok) throw new Error(`Cannot save DOCX (${saved.error.code}): ${saved.error.message}`)
  return saved.bytes
}

export function readBatch(
  host: AutomationHost,
  operations: readonly AutomationOperation[],
  expectedRevision?: number,
) {
  const response = host.execute({ operations, expectedRevision })
  const values = response.results.map((result) => {
    if (result.status === "error") {
      throw new Error(`DOCX read failed (${result.error.code}): ${result.error.message}`)
    }
    return result.status === "ok" ? result.value : undefined
  })
  return { values, revision: response.revision }
}

export function valueOf<K extends AutomationValue["kind"]>(
  value: AutomationValue | undefined,
  kind: K,
): Extract<AutomationValue, { kind: K }> {
  if (value?.kind !== kind) throw new Error(`Automation host did not return ${kind}`)
  return value as Extract<AutomationValue, { kind: K }>
}

export function readParagraphs(host: AutomationHost) {
  const doc = readBatch(host, [{ op: "getDocument" }])
  const document = valueOf(doc.values[0], "handle").handle
  const story = readBatch(host, [{ op: "getBody", document }], doc.revision)
  const body = valueOf(story.values[0], "handle").handle
  const list = readBatch(host, [{ op: "getParagraphs", body }], story.revision)
  const handles = valueOf(list.values[0], "handles").handles
  const ids = readBatch(
    host,
    handles.map((paragraph) => ({ op: "getParagraphId", paragraph })),
    list.revision,
  )
  const byId = new Map<string, number>()
  for (const [i, value] of ids.values.entries()) {
    const id = valueOf(value, "text").text
    if (!id || byId.has(id)) throw new Error("Cannot address DOCX paragraphs without unique IDs")
    byId.set(id, i)
  }
  return {
    revision: ids.revision,
    handles,
    byId,
  }
}
