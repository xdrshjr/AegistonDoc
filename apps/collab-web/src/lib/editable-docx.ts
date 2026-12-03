import {
  readZip,
  resolveInternalTarget,
  WML_NAMESPACE_URI,
  writeZip,
} from "@docx-editor.dev/core/store"

const relationshipsNamespace = "http://schemas.openxmlformats.org/package/2006/relationships"
const officeDocumentRelationship =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"

export function ensureEditableDocx(source: ArrayBuffer): ArrayBuffer | Uint8Array {
  const zip = readZip(new Uint8Array(source))
  if (!zip.ok) return source
  const relationshipsPart = zip.entries.get("/_rels/.rels")
  if (!relationshipsPart) return source

  const parser = new DOMParser()
  const decoder = new TextDecoder()
  const relationships = parser.parseFromString(decoder.decode(relationshipsPart), "application/xml")
  const main = Array.from(
    relationships.getElementsByTagNameNS(relationshipsNamespace, "Relationship"),
  ).find((element) => element.getAttribute("Type") === officeDocumentRelationship)
  if (!main || main.getAttribute("TargetMode") === "External") return source
  const target = main.getAttribute("Target")
  if (!target) return source
  const resolved = resolveInternalTarget("/", target)
  if (!resolved.ok) return source
  const mainPart = zip.entries.get(resolved.partName)
  if (!mainPart) return source

  const document = parser.parseFromString(decoder.decode(mainPart), "application/xml")
  const body = Array.from(document.documentElement.children).find(
    (element) => element.namespaceURI === WML_NAMESPACE_URI && element.localName === "body",
  )
  if (document.doctype || !body || body.getElementsByTagNameNS(WML_NAMESPACE_URI, "p").length) {
    return source
  }

  const paragraph = document.createElementNS(
    WML_NAMESPACE_URI,
    body.prefix ? `${body.prefix}:p` : "p",
  )
  const section = Array.from(body.children).find(
    (element) => element.namespaceURI === WML_NAMESPACE_URI && element.localName === "sectPr",
  )
  body.insertBefore(paragraph, section ?? null)
  const entries = new Map(zip.entries)
  entries.set(
    resolved.partName,
    new TextEncoder().encode(new XMLSerializer().serializeToString(document)),
  )
  return writeZip(entries)
}
