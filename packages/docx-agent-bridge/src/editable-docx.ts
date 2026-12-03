import {
  bodyStoryRoot,
  createNodeIdAllocator,
  insertChildren,
  readOoxmlPackage,
  serializeOoxmlPart,
  storyParagraphs,
  WML_NAMESPACE_URI,
  writeZip,
  type OoxmlPackageLimits,
  type OoxmlParagraphNode,
} from "@docx-editor.dev/core/store"
import type { DocxBytes } from "./host"

/** Add an initial paragraph to a legacy empty body, keeping all other package entries. */
export function ensureEditableDocx(source: DocxBytes, limits?: OoxmlPackageLimits): DocxBytes {
  const loaded = readOoxmlPackage(
    source instanceof Uint8Array ? source : new Uint8Array(source),
    limits,
  )
  if (!loaded.ok) return source
  const pkg = loaded.package
  const part = pkg.parts.get(pkg.mainDocumentPart)
  if (!part) return source
  const body = bodyStoryRoot(part)
  if (!body || body.kind === "textValue" || storyParagraphs(body).length) return source

  const section = body.children.findIndex(
    (node) =>
      node.kind !== "textValue" &&
      node.namespaceUri === WML_NAMESPACE_URI &&
      node.localName === "sectPr",
  )
  const paragraph: OoxmlParagraphNode = {
    id: createNodeIdAllocator(part)(),
    kind: "paragraph",
    namespaceUri: WML_NAMESPACE_URI,
    localName: "p",
    prefix: body.prefix,
    namespaceBindings: [],
    attributes: [],
    children: [],
  }
  const edited = insertChildren(part, body.id, section === -1 ? body.children.length : section, [
    paragraph,
  ])
  if (!edited.ok) return source

  // The store authors new Word elements with the w prefix. Serialize a default
  // Word namespace with the same explicit prefix so later transactions can use it.
  const root = edited.part.root
  const namespaceBindings = root.namespaceBindings.filter(
    (binding) => binding.prefix !== "" || binding.namespaceUri !== WML_NAMESPACE_URI,
  )
  const xml = serializeOoxmlPart({ ...edited.part, root: { ...root, namespaceBindings } })
  const entries = new Map(pkg.partBytes)
  entries.set(part.name, new TextEncoder().encode(xml))
  return writeZip(entries)
}
