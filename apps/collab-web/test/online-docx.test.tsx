// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { openTreeSession } from "@docx-editor.dev/core/binding"
import { blankDocumentBytes, type DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { readZip, WML_NAMESPACE_URI, writeZip } from "@docx-editor.dev/core/store"
import { ensureEditableDocx, inspectDocument } from "@workspace/docx-agent-bridge"
import { ThemeProvider } from "@workspace/ui/components/theme-provider"
import OnlineDocx from "../src/components/online-docx"
import { applyTrackedOp, decideRevision, findRevision } from "../src/lib/document-review"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it.each([false, true])("renders the Chinese editor controls with readOnly=%s", async (readOnly) => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const { container, findByRole } = render(
    <ThemeProvider app="collab">
      <OnlineDocx source="blank" readOnly={readOnly} connect={vi.fn()} onChange={vi.fn()} />
    </ThemeProvider>,
  )
  const navigation = await findByRole("button", { name: "打开导航" })
  expect(navigation.closest(".collab-docx-nav")).toBeTruthy()
  const zoom = await findByRole("button", { name: "放大" })
  expect(zoom.closest(".collab-docx-zoombar")).toBeTruthy()

  if (readOnly) {
    expect(container.querySelector(".collab-docx-dock")).toBeNull()
    return
  }
  const dock = container.querySelector<HTMLElement>(".collab-docx-dock .collab-docx-toolbar")
  if (!dock) throw new Error("缺少格式化工具栏")
  expect(dock.hasAttribute("data-overflow")).toBe(true)
  const toolbar = within(dock)
  expect(toolbar.getByRole("button", { name: /撤销/ })).toBeTruthy()
  expect(toolbar.getByRole("button", { name: /加粗/ })).toBeTruthy()
  expect(toolbar.getByRole("button", { name: /增大字号/ })).toBeTruthy()
  expect(toolbar.queryByRole("button", { name: /Undo|Bold/i })).toBeNull()
  expect(toolbar.queryByRole("button", { name: /缩放|放大|缩小/ })).toBeNull()
})

it("switches between edit and suggesting on the same editor instance", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const connect = vi.fn<(editor: DocxEditorInstance | null) => void>()
  const onChange = vi.fn()
  const view = (editingMode?: "edit" | "suggesting") => (
    <ThemeProvider app="collab">
      <OnlineDocx
        source="blank"
        readOnly={false}
        author="Reviewer"
        editingMode={editingMode}
        connect={connect}
        onChange={onChange}
      />
    </ThemeProvider>
  )
  const { rerender } = render(view())
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  const editor = connect.mock.lastCall?.[0]
  if (!editor) throw new Error("缺少在线编辑器")
  expect(editor.snapshot().editingMode).toBe("editing")

  rerender(view("suggesting"))
  expect(editor.snapshot().editingMode).toBe("suggesting")
  rerender(view("edit"))
  expect(editor.snapshot().editingMode).toBe("editing")
  expect(connect).toHaveBeenCalledTimes(1)
})

it("opens a legacy Pandoc DOCX in view mode and types into it after editing is enabled", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const blank = readZip(blankDocumentBytes())
  if (!blank.ok) throw new Error(blank.reason)
  const entries = new Map(blank.entries)
  const mainPart = "/word/document.xml"
  entries.set(
    mainPart,
    new TextEncoder().encode(
      `<w:document xmlns:w="${WML_NAMESPACE_URI}"><w:body>
        <w:sectPr><w:footnotePr><w:numRestart w:val="eachSect"/></w:footnotePr></w:sectPr>
      </w:body></w:document>`,
    ),
  )
  const source = Uint8Array.from(writeZip(entries)).buffer
  const old = openTreeSession(new Uint8Array(source))
  if (!old.ok) throw new Error(old.reason)
  expect(old.session.editable).toBe(false)

  const repaired = ensureEditableDocx(source)
  const archive = readZip(new Uint8Array(repaired))
  if (!archive.ok) throw new Error(archive.reason)
  expect(archive.entries.get("/word/styles.xml")).toEqual(entries.get("/word/styles.xml"))
  const xml = new TextDecoder().decode(archive.entries.get(mainPart))
  expect(xml).toMatch(/<w:p\s*\/>\s*<w:sectPr>/)
  expect(xml).toContain('w:val="eachSect"')

  const connected = vi.fn<(editor: DocxEditorInstance | null) => void>()
  const onChange = vi.fn()
  const view = (readOnly: boolean) => (
    <ThemeProvider app="collab">
      <OnlineDocx source={source} readOnly={readOnly} connect={connected} onChange={onChange} />
    </ThemeProvider>
  )
  const { getByRole, rerender } = render(view(true))
  await waitFor(() =>
    expect(connected).toHaveBeenCalledWith(expect.objectContaining({ save: expect.any(Function) })),
  )
  const editor = connected.mock.lastCall?.[0]
  if (!editor) throw new Error("缺少在线编辑器")
  expect(connected).toHaveBeenCalledTimes(1)
  expect(editor.surface?.session.editable).toBe(true)
  expect(editor.snapshot().editable).toBe(false)
  const initial = inspectDocument(source).paragraphs
  expect(initial).toHaveLength(1)
  expect(inspectDocument(editor).paragraphs).toEqual(initial)
  expect(onChange).not.toHaveBeenCalled()

  rerender(view(false))
  expect(editor.snapshot().editable).toBe(true)
  const text = "控制流完整性"
  fireEvent(
    getByRole("textbox"),
    new InputEvent("beforeinput", { inputType: "insertText", data: text, cancelable: true }),
  )
  await waitFor(() => expect(inspectDocument(editor).paragraphs[0].text).toBe(text))
  expect(getByRole("textbox").textContent).toContain(text)
  expect(onChange).toHaveBeenCalled()

  const saved = await editor.save()
  const reopened = openTreeSession(new Uint8Array(saved))
  if (!reopened.ok) throw new Error(reopened.reason)
  expect(reopened.session.editable).toBe(true)
  const savedArchive = readZip(new Uint8Array(saved))
  if (!savedArchive.ok) throw new Error(savedArchive.reason)
  expect(new TextDecoder().decode(savedArchive.entries.get(mainPart))).toContain(text)
  expect(ensureEditableDocx(saved)).toBe(saved)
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
