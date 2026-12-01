// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { readZip } from "@docx-editor.dev/core/store"
import { inspectDocument } from "@workspace/docx-agent-bridge"
import { ThemeProvider } from "@workspace/ui/components/theme-provider"
import OnlineDocx from "../src/components/online-docx"
import { applyTrackedOp, decideRevision, findRevision } from "../src/lib/document-review"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it("uses the live editor to round-trip native tracked changes and accept the selected revision", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const connected = vi.fn<(editor: DocxEditorInstance | null) => void>()
  render(
    <ThemeProvider app="collab">
      <OnlineDocx
        source="blank"
        readOnly={false}
        author="Reviewer"
        connect={connected}
        onChange={() => {}}
      />
    </ThemeProvider>,
  )
  await waitFor(() =>
    expect(connected).toHaveBeenCalledWith(expect.objectContaining({ save: expect.any(Function) })),
  )
  const editor = connected.mock.lastCall?.[0]
  if (!editor) throw new Error("缺少在线编辑器")
  expect(editor.snapshot().reviewDisplayMode).toBe("all-markup")
  const para_id = inspectDocument(editor).paragraphs[0].para_id
  act(() => {
    applyTrackedOp(editor, { op: "replace_paragraph", op_id: "seed", para_id, text: "Original" })
    const initial = inspectDocument(editor).revisions[0]
    const inserted = findRevision(editor, initial)
    if (!inserted) throw new Error("缺少初始修订")
    decideRevision(editor, [inserted.key], "accept")
    applyTrackedOp(editor, {
      op: "replace_paragraph",
      op_id: "replacement",
      para_id,
      text: "Updated",
    })
    applyTrackedOp(editor, { op: "add_comment", op_id: "note", para_id, text: "Check the term" })
  })
  const snapshot = inspectDocument(editor)
  expect(snapshot.revisions.map(({ kind }) => kind)).toEqual(
    expect.arrayContaining(["insert", "delete"]),
  )
  expect(snapshot.comments[0].text).toBe("Check the term")
  const saved = readZip(new Uint8Array(await editor.save()))
  if (!saved.ok) throw new Error(saved.reason)
  const xml = new TextDecoder().decode(
    [...saved.entries].find(
      ([name]) => name.endsWith("/word/document.xml") || name === "word/document.xml",
    )?.[1],
  )
  expect(xml).toContain("<w:ins")
  expect(xml).toContain("<w:del")
  const revision = snapshot.revisions.find(({ kind }) => kind === "insert")!
  const placement = findRevision(editor, revision)!
  act(() => decideRevision(editor, [placement.key], "accept"))
  expect(
    inspectDocument(editor).revisions.some(({ revision_ids }) =>
      revision_ids.includes(revision.revision_ids[0]),
    ),
  ).toBe(false)
})
