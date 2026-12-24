import { createServerAutomationHost } from "@docx-editor.dev/core/automation"
import {
  OFFICE_MATH_NAMESPACE_URI,
  readZip,
  WML_NAMESPACE_URI,
  writeZip,
} from "@docx-editor.dev/core/store"
import type { DocOp } from "@workspace/api-client/collab"
import { zDocxInspectResponse } from "@workspace/api-client/collab/zod"
import { describe, expect, it, vi } from "vitest"
import { applyDocOps, ensureEditableDocx, inspectDocument } from "./index"

const contentTypes = "http://schemas.openxmlformats.org/package/2006/content-types"
const packageRels = "http://schemas.openxmlformats.org/package/2006/relationships"
const documentRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

function docx(body: string) {
  const parts = {
    "[Content_Types].xml": `
      <Types xmlns="${contentTypes}">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      </Types>`,
    "_rels/.rels": `
      <Relationships xmlns="${packageRels}">
        <Relationship Id="rId1" Type="${documentRels}/officeDocument" Target="word/document.xml"/>
      </Relationships>`,
    "word/_rels/document.xml.rels": `
      <Relationships xmlns="${packageRels}">
        <Relationship Id="rId1" Type="${documentRels}/styles" Target="styles.xml"/>
      </Relationships>`,
    "word/document.xml": `
      <w:document xmlns:w="${WML_NAMESPACE_URI}" xmlns:m="${OFFICE_MATH_NAMESPACE_URI}"
                  xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
        <w:body>${body}<w:sectPr/></w:body>
      </w:document>`,
    "word/styles.xml": `
      <w:styles xmlns:w="${WML_NAMESPACE_URI}">
        <w:style w:type="paragraph" w:styleId="Heading1">
          <w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr>
        </w:style>
        <w:style w:type="paragraph" w:styleId="ProjectSubheading">
          <w:basedOn w:val="SubheadingBase"/>
        </w:style>
        <w:style w:type="paragraph" w:styleId="SubheadingBase">
          <w:pPr><w:outlineLvl w:val="1"/></w:pPr>
        </w:style>
      </w:styles>`,
  }
  const encoder = new TextEncoder()
  return writeZip(
    new Map(Object.entries(parts).map(([name, xml]) => [name, encoder.encode(xml.trim())])),
  )
}

function fixture() {
  return docx(`
    <w:p w14:paraId="10000001"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Methods</w:t></w:r></w:p>
    <w:p><w:r><w:t>Original</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="ProjectSubheading"/></w:pPr><w:r><w:t>Measurements</w:t></w:r></w:p>
    <w:p><w:r><w:t>Previous paragraph</w:t></w:r></w:p>
    <w:p><w:r><w:t>Anchor</w:t></w:r></w:p>
    <w:p><w:r><w:t>Remove me</w:t></w:r></w:p>
    <w:p><w:r><w:t>Inline formula</w:t></w:r><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>
    <w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2400"/></w:tblGrid><w:tr><w:tc>
      <w:tcPr/><w:p><w:r><w:t>Cell text</w:t></w:r></w:p>
    </w:tc></w:tr></w:tbl>
    <w:p><m:oMathPara><m:oMath><m:r><m:t>y</m:t></m:r></m:oMath></m:oMathPara></w:p>
    <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Results</w:t></w:r></w:p>
  `)
}

function open(bytes: Uint8Array) {
  const opened = createServerAutomationHost(bytes)
  if (!opened.ok) throw new Error(opened.reason)
  return opened.host
}

function fullBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer
}

function readParts(bytes: Uint8Array) {
  const result = readZip(bytes)
  if (!result.ok) throw new Error(result.reason)
  const decoder = new TextDecoder()
  return new Map(
    [...result.entries].map(([name, content]) => [
      name.replace(/^\//, ""),
      decoder.decode(content),
    ]),
  )
}

it("repairs a legacy body in Node and reuses its initial paragraph ID across byte opens", () => {
  expect(typeof DOMParser).toBe("undefined")
  expect(typeof XMLSerializer).toBe("undefined")
  const source = docx("")
  const originalParts = readParts(source)
  const repaired = ensureEditableDocx(source)
  const repairedParts = readParts(new Uint8Array(repaired))
  expect(repairedParts.get("word/document.xml")).toMatch(/<w:p\s*\/>\s*<w:sectPr/)
  for (const [name, xml] of originalParts) {
    if (name !== "word/document.xml") expect(repairedParts.get(name)).toBe(xml)
  }
  expect(readParts(source)).toEqual(originalParts)
  expect(ensureEditableDocx(repaired)).toBe(repaired)
  const normal = fixture()
  expect(ensureEditableDocx(normal)).toBe(normal)

  const snapshot = inspectDocument(source)
  expect(snapshot.paragraphs).toMatchObject([
    { para_id: expect.stringMatching(/^[0-9A-F]{8}$/), text: "" },
  ])
  const { para_id } = snapshot.paragraphs[0]
  expect(inspectDocument(fullBuffer(source)).paragraphs).toEqual(snapshot.paragraphs)
  const inserted = applyDocOps(source, [
    { op: "insert_paragraph", op_id: "insert", para_id, position: "after", text: "New paragraph" },
  ])
  expect(inserted.skipped_ops).toEqual([])
  expect(inserted.applied_op_ids).toEqual(["insert"])
  expect(inspectDocument(inserted.bytes).paragraphs).toMatchObject([
    { para_id, text: "" },
    { text: "New paragraph" },
  ])

  const replaced = applyDocOps(source, [
    { op: "replace_paragraph", op_id: "replace", para_id, text: "First paragraph" },
  ])
  expect(replaced.skipped_ops).toEqual([])
  expect(replaced.applied_op_ids).toEqual(["replace"])
  expect(inspectDocument(replaced.bytes).paragraphs).toMatchObject([
    { para_id, text: "First paragraph" },
  ])
})

function paragraphId(snapshot: ReturnType<typeof inspectDocument>, text: string) {
  const found = snapshot.paragraphs.find((paragraph) => paragraph.text === text)
  if (!found) throw new Error(`Missing paragraph: ${text}`)
  return found.para_id
}

function operations(snapshot: ReturnType<typeof inspectDocument>): DocOp[] {
  return [
    {
      op: "replace_paragraph",
      op_id: "replace",
      para_id: paragraphId(snapshot, "Original"),
      text: "Updated",
    },
    {
      op: "insert_paragraph",
      op_id: "before",
      para_id: paragraphId(snapshot, "Anchor"),
      text: "Before",
      position: "before",
    },
    {
      op: "insert_paragraph",
      op_id: "after",
      para_id: paragraphId(snapshot, "Anchor"),
      text: "After",
      position: "after",
    },
    { op: "delete_paragraph", op_id: "delete", para_id: paragraphId(snapshot, "Remove me") },
    {
      op: "add_comment",
      op_id: "comment",
      para_id: paragraphId(snapshot, "Anchor"),
      text: "Check this measurement.",
    },
  ]
}

describe("inspectDocument", () => {
  it("returns stable canonical IDs, inherited and direct outline levels, tables and distinct OMML anchors", () => {
    const bytes = fixture()
    const snapshot = inspectDocument(bytes)
    expect(inspectDocument(fullBuffer(bytes))).toEqual(snapshot)
    expect(zDocxInspectResponse.parse(snapshot)).toEqual(snapshot)
    expect(snapshot.paragraphs).toHaveLength(10)
    expect(new Set(snapshot.paragraphs.map(({ para_id }) => para_id)).size).toBe(10)

    const methods = paragraphId(snapshot, "Methods")
    const measurements = paragraphId(snapshot, "Measurements")
    const results = paragraphId(snapshot, "Results")
    expect(methods).toBe("10000001")
    expect(snapshot.sections).toEqual([
      { para_id: methods, title: "Methods", level: 1, parent_para_id: null },
      { para_id: measurements, title: "Measurements", level: 2, parent_para_id: methods },
      { para_id: results, title: "Results", level: 1, parent_para_id: null },
    ])
    expect(snapshot.paragraphs[2]).toMatchObject({
      style_id: "ProjectSubheading",
      heading_level: 2,
      section_path: [methods, measurements],
    })
    const cell = paragraphId(snapshot, "Cell text")
    expect(snapshot.tables).toEqual([
      { table_id: `table:${cell}`, para_ids: [cell], parent_table_id: null },
    ])
    expect(snapshot.paragraphs[7]).toMatchObject({
      table_id: `table:${cell}`,
      section_path: [methods, measurements],
    })
    expect(snapshot.equations.map(({ para_id, kind }) => ({ para_id, kind }))).toEqual([
      { para_id: snapshot.paragraphs[6].para_id, kind: "inline" },
      { para_id: snapshot.paragraphs[8].para_id, kind: "display" },
    ])
    for (const equation of snapshot.equations) {
      expect(
        snapshot.paragraphs.find(({ para_id }) => para_id === equation.para_id)?.math_anchors,
      ).toContain(equation.equation_id)
    }
  })
})

describe("applyDocOps", () => {
  it("preserves native tracked edits, stable targets and comment anchors after saving", () => {
    const bytes = fixture()
    const original = inspectDocument(bytes)
    const ops = operations(original)
    const result = applyDocOps(fullBuffer(bytes), ops, { author: "Academic Reviewer" })
    expect(result.skipped_ops).toEqual([])
    expect(result.applied_op_ids).toEqual(ops.map(({ op_id }) => op_id))
    const saved = readParts(result.bytes)
    const xml = saved.get("word/document.xml")!
    expect(xml).toMatch(/<w:ins\b[^>]*w:author="Academic Reviewer"/)
    expect(xml).toMatch(/<w:del\b[^>]*w:author="Academic Reviewer"/)
    expect(xml).toMatch(/<w:pPr><w:rPr><w:ins\b/)
    expect(xml).toMatch(/<w:pPr><w:rPr><w:del\b/)
    expect(xml).toContain("<w:delText>Original</w:delText>")
    expect(xml).toContain("<w:delText>Remove me</w:delText>")
    expect(xml).toContain("<w:commentRangeStart")
    expect(saved.get("word/comments.xml")).toContain("Check this measurement.")

    const snapshot = inspectDocument(result.bytes)
    const anchorId = paragraphId(original, "Anchor")
    const anchorIndex = snapshot.paragraphs.findIndex(({ para_id }) => para_id === anchorId)
    expect(
      snapshot.paragraphs.slice(anchorIndex - 1, anchorIndex + 2).map(({ text }) => text),
    ).toEqual(["Before", "Anchor", "After"])
    expect(paragraphId(snapshot, "Updated")).toBe(paragraphId(original, "Original"))
    expect(snapshot.equations).toEqual(original.equations)
    expect(snapshot.tables).toEqual(original.tables)
    expect(snapshot.revisions.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["insert", "delete"]),
    )
    expect(snapshot.comments).toEqual([
      expect.objectContaining({
        comment_id: result.added_comments[0].comment_id,
        author: "Academic Reviewer",
        text: "Check this measurement.",
        start_para_id: anchorId,
        end_para_id: anchorId,
        resolved: false,
      }),
    ])
  })

  it("reports duplicate IDs and replays a saved version with its applied IDs without further edits", () => {
    const bytes = fixture()
    const edits = operations(inspectDocument(bytes))
    const result = applyDocOps(bytes, [...edits, edits[1], edits[4]])
    expect(result.skipped_ops).toEqual([
      { op_id: "before", reason: "duplicate_op_id" },
      { op_id: "comment", reason: "duplicate_op_id" },
    ])
    expect(result.applied_op_ids).toEqual(edits.map(({ op_id }) => op_id))
    const replay = applyDocOps(result.bytes, edits, { applied_op_ids: result.applied_op_ids })
    expect(replay.applied_op_ids).toEqual([])
    expect(replay.skipped_op_ids).toEqual(result.applied_op_ids)
    expect(replay.skipped_ops.every(({ reason }) => reason === "already_applied")).toBe(true)
    expect(replay.bytes).toEqual(result.bytes)
    expect(inspectDocument(replay.bytes).comments).toHaveLength(1)
  })

  it.each([true, false])(
    "matches the already-open host path with track_changes=%s",
    (track_changes) => {
      const bytes = fixture()
      const host = open(bytes)
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"))
      try {
        const original = inspectDocument(host)
        expect(original).toEqual(inspectDocument(bytes))
        const edits = operations(original)
        const options = { track_changes }
        const bytesResult = applyDocOps(bytes, edits, options)
        const liveResult = applyDocOps(host, edits, options)
        const { bytes: output, ...metadata } = bytesResult
        expect(liveResult).toEqual(metadata)
        expect(liveResult.applied_op_ids).toEqual(edits.map(({ op_id }) => op_id))

        const fromBytes = inspectDocument(output)
        expect(fromBytes.revisions.length > 0).toBe(track_changes)
        expect(fromBytes.paragraphs.map(({ text }) => text)).not.toContain("Remove me")
        expect(inspectDocument(host)).toEqual(fromBytes)
        const replay = applyDocOps(host, edits, { applied_op_ids: liveResult.applied_op_ids })
        expect(replay.skipped_op_ids).toEqual(liveResult.applied_op_ids)
        expect(inspectDocument(host).comments).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        host.dispose()
      }
    },
  )

  it("keeps later operations on the original anchor when a leading insertion splits it", () => {
    const bytes = docx(
      "<w:p><w:r><w:t>First</w:t></w:r></w:p><w:p><w:r><w:t>Last</w:t></w:r></w:p>",
    )
    const initial = inspectDocument(bytes)
    const para_id = paragraphId(initial, "First")
    const applied = applyDocOps(bytes, [
      { op: "insert_paragraph", op_id: "lead", para_id, position: "before", text: "Lead" },
      { op: "add_comment", op_id: "first-comment", para_id, text: "First paragraph comment" },
    ])
    expect(applied.skipped_ops).toEqual([])
    const snapshot = inspectDocument(applied.bytes)
    expect(snapshot.paragraphs.map((paragraph) => paragraph.text)).toEqual([
      "Lead",
      "First",
      "Last",
    ])
    const firstId = paragraphId(snapshot, "First")
    expect(applied.reassigned_para_ids).toEqual({ [para_id]: firstId })
    expect(snapshot.comments[0].start_para_id).toBe(firstId)
  })

  it.each([
    { bytes: docx("<w:p><w:r><w:t>Only</w:t></w:r></w:p>"), target: "Only" },
    { bytes: fixture(), target: "Cell text" },
  ])("tracks removal of the only paragraph in its container ($target)", ({ bytes, target }) => {
    const original = inspectDocument(bytes)
    const para_id = paragraphId(original, target)
    const result = applyDocOps(bytes, [{ op: "delete_paragraph", op_id: "delete", para_id }])
    expect(result.skipped_ops).toEqual([])
    const snapshot = inspectDocument(result.bytes)
    expect(snapshot.paragraphs).toEqual(
      original.paragraphs.map((p) => (p.para_id === para_id ? { ...p, text: "" } : p)),
    )
    expect(readParts(result.bytes).get("word/document.xml")).toContain(
      `<w:delText>${target}</w:delText>`,
    )
  })

  it("tracks removal of the final paragraph by striking the preceding mark", () => {
    const bytes = docx("<w:p><w:r><w:t>Keep</w:t></w:r></w:p><w:p><w:r><w:t>Last</w:t></w:r></w:p>")
    const original = inspectDocument(bytes)
    const result = applyDocOps(bytes, [
      { op: "delete_paragraph", op_id: "last", para_id: paragraphId(original, "Last") },
    ])
    expect(result.skipped_ops).toEqual([])
    const snapshot = inspectDocument(result.bytes)
    expect(snapshot.revisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "delete",
          revision_ids: expect.arrayContaining(["0", "1"]),
        }),
      ]),
    )
    expect(readParts(result.bytes).get("word/document.xml")).toMatch(/<w:pPr><w:rPr><w:del\b/)
    expect(paragraphId(snapshot, "Keep")).toBe(paragraphId(original, "Keep"))
  })

  it("records missing anchors and engine refusals while applying valid operations in order", () => {
    const bytes = fixture()
    const original = inspectDocument(bytes)
    const para_id = paragraphId(original, "Anchor")
    const result = applyDocOps(bytes, [
      { op: "delete_paragraph", op_id: "missing", para_id: "nonexistent" },
      { op: "add_comment", op_id: "empty", para_id, text: "" },
      { op: "add_comment", op_id: "ok", para_id, text: "A valid comment" },
    ])
    expect(result.applied_op_ids).toEqual(["ok"])
    expect(result.skipped_ops).toEqual([
      { op_id: "missing", reason: "paragraph_not_found" },
      expect.objectContaining({ op_id: "empty", reason: "unsupported-content" }),
    ])
    expect(inspectDocument(result.bytes).comments).toHaveLength(1)
  })
})
