import { Cite, plugins, type CSL, type CSLName, type CSLType } from "@citation-js/core"
import "@citation-js/plugin-csl"
import "@citation-js/plugin-bibtex"
import type { CitationItem } from "@workspace/api-client/collab"
import gbStyle from "./csl/gb-t-7714-2015.csl?raw"
import ieeeStyle from "./csl/ieee.csl?raw"
import chineseLocale from "./csl/locales-zh-CN.xml?raw"

export const citationStyles = {
  "gb-t-7714-2015": "GB/T 7714-2015",
  ieee: "IEEE",
}
export type CitationStyle = keyof typeof citationStyles
export type CitationRecord = CSL

const { styles, locales } = plugins.config.get("@csl")
styles.add("gb-t-7714-2015", gbStyle)
styles.add("ieee", ieeeStyle)
locales.add("zh-CN", chineseLocale)

export const citationTypes = {
  "article-journal": "期刊论文",
  book: "专著",
  "paper-conference": "会议论文",
  chapter: "书籍章节",
  thesis: "学位论文",
  report: "报告",
  document: "文档",
  webpage: "网页",
} satisfies Partial<Record<CSLType, string>>

export type CitationFields = {
  type: keyof typeof citationTypes
  title: string
  authors: string
  venue?: string
  year?: string
  volume?: string
  issue?: string
  pages?: string
  doi?: string
  publisher?: string
  place?: string
}

const hasHan = (value: string) => /\p{Script=Han}/u.test(value)

function nameEntry(raw: string): CSLName {
  const [family, given] = raw.split(",", 2).map((part) => part.trim())
  if (given) return { family, given }
  if (!hasHan(raw) && raw.includes(" ")) {
    const parts = raw.split(/\s+/)
    return { family: parts.pop(), given: parts.join(" ") }
  }
  return { literal: raw }
}

export function citationFromFields(
  fields: CitationFields,
  id: string = crypto.randomUUID(),
): CitationRecord {
  const title = fields.title.trim()
  if (!title) throw new Error("请输入题名")
  const year = fields.year?.trim()
  if (year && !/^[1-9]\d{3}$/.test(year)) throw new Error("请输入四位年份")
  const author = fields.authors
    .split(/[;；\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map(nameEntry)
  return {
    id,
    type: fields.type,
    title,
    language: hasHan(title) ? "zh-CN" : "en-US",
    author,
    "container-title": fields.venue?.trim() || undefined,
    issued: year ? { "date-parts": [[Number(year)]] } : undefined,
    volume: fields.volume?.trim() || undefined,
    issue: fields.issue?.trim() || undefined,
    page: fields.pages?.trim() || undefined,
    DOI: fields.doi?.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "") || undefined,
    publisher: fields.publisher?.trim() || undefined,
    "publisher-place": fields.place?.trim() || undefined,
  }
}

export function citationFromItem(item: CitationItem): CitationRecord {
  return {
    id: "research:" + item.document_id,
    title: item.document_title,
    type: "document",
    language: hasHan(item.document_title) ? "zh-CN" : "en-US",
  }
}

export function parseBibTeX(source: string): CitationRecord[] {
  if (!source.trim().startsWith("@") || source.length > 100_000)
    throw new Error("请输入有效的 BibTeX（最多 100,000 字符）")
  const entries = new Cite(source).data
  if (!entries.length || entries.length > 100) throw new Error("每次导入 1–100 条 BibTeX 文献")
  return entries.map((entry) => ({
    ...entry,
    id: "bibtex:" + String(entry.id),
    language: entry.language ?? (hasHan(entry.title ?? "") ? "zh-CN" : "en-US"),
  }))
}

export function formatBibTeX(entries: CitationRecord[]): string {
  return new Cite(entries).format("bibtex").trim()
}

export function formatCitations(entries: CitationRecord[], style: CitationStyle) {
  if (!entries.length) return []
  const cite = new Cite(entries)
  const rendered = cite.format("bibliography", {
    style,
    format: "text",
    lang: style === "ieee" ? "en-US" : "zh-CN",
    asEntryArray: true,
  })
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]))
  return rendered.map(([id, text], index) => ({
    id,
    title: byId.get(id)?.title ?? id,
    inline: "[" + (index + 1) + "]",
    reference: text.trim(),
  }))
}
