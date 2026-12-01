import type { AutomationHost, ServerAutomationHostOptions } from "@docx-editor.dev/core/automation"
import {
  commentAnchorsOfStory,
  commentBodyText,
  commentItemsOf,
  commentPartNameOf,
  commentsExtendedPartNameOf,
  commentsOfPart,
  OFFICE_MATH_NAMESPACE_URI,
  type OoxmlElement,
  type OoxmlNode,
  type OoxmlPackage,
  type OoxmlPart,
  paraIdOf,
  readOoxmlPackage,
  revisionItemsOf,
  stylesPartOf,
  threadStateOfPart,
  WML_NAMESPACE_URI,
} from "@docx-editor.dev/core/store"
import type {
  CanonicalEquation,
  CanonicalParagraph,
  CanonicalSection,
  CanonicalTable,
  DocxInspectResponse,
} from "@workspace/api-client/collab"
import { readBatch, readParagraphs, saveDocx, valueOf, withHost, type DocxTarget } from "./host"

export type CanonicalDocument = Required<DocxInspectResponse>
export type InspectDocumentOptions = Pick<ServerAutomationHostOptions, "limits">

const isElement = (node: OoxmlNode): node is OoxmlElement => node.kind !== "textValue"

function children(element: OoxmlElement | undefined): OoxmlElement[] {
  const nodes: readonly OoxmlNode[] = element?.children ?? []
  return nodes.filter(isElement)
}

function wordChild(element: OoxmlElement | undefined, name: string) {
  return children(element).find(
    (node) => node.namespaceUri === WML_NAMESPACE_URI && node.localName === name,
  )
}

function wordAttribute(element: OoxmlElement | undefined, name: string) {
  return element?.attributes.find(
    (attr) => attr.namespaceUri === WML_NAMESPACE_URI && attr.localName === name,
  )?.value
}

function outlineLevel(properties: OoxmlElement | undefined): number | null | undefined {
  const value = wordAttribute(wordChild(properties, "outlineLvl"), "val")
  if (value === "9") return null
  return value !== undefined && /^[0-8]$/.test(value) ? Number(value) + 1 : undefined
}

function headingReader(pkg: OoxmlPackage) {
  const styles = new Map<string, OoxmlElement>()
  for (const style of children(stylesPartOf(pkg)?.root)) {
    const id = wordAttribute(style, "styleId")
    if (id && wordAttribute(style, "type") === "paragraph") styles.set(id, style)
  }
  return (properties: OoxmlElement | undefined, styleId: string | undefined): number | null => {
    const direct = outlineLevel(properties)
    if (direct !== undefined) return direct
    const visited = new Set<string>()
    while (styleId && !visited.has(styleId)) {
      visited.add(styleId)
      const style = styles.get(styleId)
      const level = outlineLevel(wordChild(style, "pPr"))
      if (level !== undefined) return level
      const name = wordAttribute(wordChild(style, "name"), "val")
      const heading = /^heading *([1-9])$/i.exec(name ?? "") ?? /^heading *([1-9])$/i.exec(styleId)
      if (heading) return Number(heading[1])
      styleId = wordAttribute(wordChild(style, "basedOn"), "val")
    }
    return null
  }
}

function equationsIn(paragraph: OoxmlElement, paraId: string): CanonicalEquation[] {
  const equations: CanonicalEquation[] = []
  function visit(node: OoxmlElement, display: boolean) {
    if (node.kind === "paragraph") return
    if (node.namespaceUri === OFFICE_MATH_NAMESPACE_URI) {
      if (node.localName === "oMath") {
        equations.push({
          equation_id: `equation:${paraId}:${equations.length + 1}`,
          para_id: paraId,
          kind: display ? "display" : "inline",
        })
        return
      }
      display ||= node.localName === "oMathPara"
    }
    for (const child of children(node)) visit(child, display)
  }
  for (const child of children(paragraph)) visit(child, false)
  return equations
}

interface TableAnchor {
  nodeId: string
  parent?: TableAnchor
  paraIds: string[]
}

function tableId(table: TableAnchor): string {
  return table.paraIds.length ? `table:${table.paraIds[0]}` : `table:node:${table.nodeId}`
}

function readStructure(part: OoxmlPart, pkg: OoxmlPackage, texts: Map<string, string>) {
  const sections: CanonicalSection[] = []
  const paragraphs: CanonicalParagraph[] = []
  const equations: CanonicalEquation[] = []
  const tables: TableAnchor[] = []
  const sectionPath: CanonicalSection[] = []
  const paragraphTable = new Map<CanonicalParagraph, TableAnchor>()
  const idsByNode = new Map<string, string>()
  const headingLevel = headingReader(pkg)

  function visit(node: OoxmlElement, table?: TableAnchor) {
    if (node.kind === "table") {
      table = { nodeId: node.id, parent: table, paraIds: [] }
      tables.push(table)
    }
    if (node.kind === "paragraph") {
      const paraId = paraIdOf(node)
      const text = paraId === null ? undefined : texts.get(paraId)
      if (paraId === null || text === undefined) return
      idsByNode.set(node.id, paraId)
      const properties = wordChild(node, "pPr")
      const style_id = wordAttribute(wordChild(properties, "pStyle"), "val")
      const level = headingLevel(properties, style_id)
      // Table headings keep their level without opening a section in the main outline.
      if (level !== null && !table) {
        while (sectionPath.length && sectionPath[sectionPath.length - 1].level >= level) {
          sectionPath.pop()
        }
        const section = {
          para_id: paraId,
          title: text,
          level,
          parent_para_id: sectionPath.at(-1)?.para_id ?? null,
        }
        sectionPath.push(section)
        sections.push(section)
      }
      const math = equationsIn(node, paraId)
      equations.push(...math)
      const paragraph: CanonicalParagraph = {
        para_id: paraId,
        text,
        style_id: style_id ?? null,
        heading_level: level,
        section_path: sectionPath.map((section) => section.para_id),
        table_id: null,
        math_anchors: math.map((equation) => equation.equation_id),
      }
      paragraphs.push(paragraph)
      if (table) {
        paragraphTable.set(paragraph, table)
        table.paraIds.push(paraId)
      }
      return
    }
    for (const child of children(node)) visit(child, table)
  }

  const body = wordChild(part.root, "body")
  if (!body) throw new Error("Cannot inspect DOCX without a main document body")
  visit(body)
  for (const [paragraph, table] of paragraphTable) paragraph.table_id = tableId(table)
  const tableAnchors: CanonicalTable[] = tables.map((table) => ({
    table_id: tableId(table),
    para_ids: table.paraIds,
    parent_table_id: table.parent ? tableId(table.parent) : null,
  }))
  return { paragraphs, sections, equations, tables: tableAnchors, idsByNode }
}

function reviewSummaries(pkg: OoxmlPackage, part: OoxmlPart, idsByNode: Map<string, string>) {
  const revisions = revisionItemsOf(part).map((item) => {
    const ids = new Set<string>()
    for (const range of item.ranges) {
      for (const position of [range.start, range.end]) {
        const id = idsByNode.get(position.paragraphId)
        if (id !== undefined) ids.add(id)
      }
    }
    return {
      revision_ids: [...new Set(item.addresses.map(({ id }) => id))],
      kind: item.revisionKind,
      mark_direction: item.markDirection ?? null,
      author: item.author,
      date: item.date ?? null,
      para_ids: [...ids],
    }
  })

  const commentsPart = pkg.parts.get(commentPartNameOf(pkg, part.name))
  const extendedPart = pkg.parts.get(commentsExtendedPartNameOf(pkg, part.name))
  const comments = commentsPart
    ? commentItemsOf(
        commentsOfPart(commentsPart),
        commentAnchorsOfStory(part),
        extendedPart ? threadStateOfPart(extendedPart) : new Map(),
      ).map(({ id, comment, range, parentId, resolved }) => ({
        comment_id: id,
        author: comment.author,
        date: comment.date ?? null,
        text: commentBodyText(comment),
        start_para_id: range ? (idsByNode.get(range.start.paragraphId) ?? null) : null,
        end_para_id: range ? (idsByNode.get(range.end.paragraphId) ?? null) : null,
        parent_comment_id: parentId ?? null,
        resolved,
      }))
    : []
  return { revisions, comments }
}

function inspectHost(host: AutomationHost, { limits }: InspectDocumentOptions): CanonicalDocument {
  const { handles, byId, revision } = readParagraphs(host)
  const text = readBatch(
    host,
    handles.map((paragraph) => ({
      op: "getReviewedText",
      span: { paragraph },
      version: "current",
    })),
    revision,
  )
  const texts = new Map(
    [...byId].map(([id, index]) => [id, valueOf(text.values[index], "text").text]),
  )
  // The automation protocol has no raw outline or OMML query. Read the host's canonical package
  // with the same bounded OPC reader used to open documents, keeping writes on the host.
  const snapshot = readOoxmlPackage(saveDocx(host), limits)
  if (!snapshot.ok) throw new Error(`Cannot inspect DOCX (${snapshot.reason})`)
  const pkg = snapshot.package
  const part = pkg.parts.get(pkg.mainDocumentPart)
  if (!part) throw new Error("Cannot inspect DOCX without a main document part")
  const { idsByNode, ...structure } = readStructure(part, pkg, texts)
  return { ...structure, ...reviewSummaries(pkg, part, idsByNode) }
}

/** Inspect the main story, including its table cells, with current text and pending review. */
export function inspectDocument(
  input: DocxTarget,
  options: InspectDocumentOptions = {},
): CanonicalDocument {
  return withHost(input, (host) => inspectHost(host, options), options)
}
