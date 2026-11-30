import type { KbRole } from "@workspace/api-client/kb"
import { useAuthClient } from "@workspace/ui/auth"

export const kbReaders = ["kb_admin", "kb_editor", "kb_viewer"] as const satisfies readonly KbRole[]
export const kbEditors = ["kb_admin", "kb_editor"] as const satisfies readonly KbRole[]
export const pageSize = 20
export const numeric = "font-mono tabular-nums"

export function useKbOptions() {
  const { client } = useAuthClient()
  return { client, throwOnError: true as const }
}

const done = { dot: "emerald", ring: "done" } as const
const progress = { dot: "amber", ring: "progress" } as const
const pending = { dot: "muted", ring: "warning" } as const
const blocked = { dot: "rose", ring: "blocked" } as const
const statusStyles = {
  ok: done,
  succeeded: done,
  parsed: done,
  approved: done,
  resolved: done,
  running: progress,
  parsing: progress,
  pending,
  open: pending,
  partial: { dot: "amber", ring: "warning" },
  unconfigured: { dot: "amber", ring: "warning" },
  failed: blocked,
  error: blocked,
  rejected: blocked,
  dismissed: blocked,
} as const

export function kbStatus(status: string) {
  return Object.hasOwn(statusStyles, status)
    ? statusStyles[status as keyof typeof statusStyles]
    : ({ dot: "muted", ring: "todo" } as const)
}

export function formatBbox(page: number, bbox?: readonly number[] | null) {
  return "p." + page + (bbox?.length ? " · [" + bbox.join(", ") + "]" : "")
}

export function fieldText(fields: FormData, name: string) {
  return String(fields.get(name) ?? "")
}

export function httpUrl(value: string, message = "链接必须使用 http 或 https 协议") {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(message)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(message)
  }
  return url.href
}

export function storageUrl(value: string) {
  const message = "存储服务返回了无效的链接"
  if (value.startsWith("/")) {
    let url: URL
    try {
      url = new URL(value, window.location.origin)
    } catch {
      throw new Error(message)
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.origin !== window.location.origin
    ) {
      throw new Error(message)
    }
    return url.pathname + url.search + url.hash
  }
  return httpUrl(value, message)
}
