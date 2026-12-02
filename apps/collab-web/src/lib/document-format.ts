import type { DocumentInfo } from "@workspace/api-client/collab"

export type DocumentSort = "updated_desc" | "created_desc" | "title_asc"

const dateFormat = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

export function formatRelativeTime(iso: string, now = Date.now()): string {
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return "—"

  const minutes = Math.floor((now - timestamp) / 60_000)
  if (minutes < 1) return "刚刚"
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
  if (minutes < 10_080) return `${Math.floor(minutes / 1440)} 天前`
  return dateFormat.format(timestamp)
}

const byteUnits = ["B", "KB", "MB", "GB", "TB"]

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const unit = Math.min(Math.floor(Math.log2(bytes) / 10), byteUnits.length - 1)
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${byteUnits[unit]}`
}

const tones = ["indigo", "slate", "teal", "amber", "plum"] as const

export function getDocumentTone(id: string): (typeof tones)[number] {
  let hash = 0
  for (let i = 0; i < id.length; i++) {
    hash = Math.imul(hash, 31) + id.charCodeAt(i)
  }
  return tones[(hash >>> 0) % tones.length]
}

export function sortDocuments(items: DocumentInfo[], sortBy: DocumentSort): DocumentInfo[] {
  if (sortBy === "title_asc")
    return [...items].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"))
  const field = sortBy === "created_desc" ? "created_at" : "updated_at"
  return [...items].sort((a, b) => Date.parse(b[field]) - Date.parse(a[field]))
}

export const statusMeta = {
  active: { label: "使用中", dot: "var(--status-success)" },
  draft: { label: "草稿", dot: "var(--status-warning)" },
  archived: { label: "已归档", dot: "var(--fg-tertiary)" },
}
