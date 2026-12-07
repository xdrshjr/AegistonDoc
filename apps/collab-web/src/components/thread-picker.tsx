import { useQuery } from "@tanstack/react-query"
import { listThreads } from "@workspace/api-client/collab"
import { QueryStatus } from "@workspace/ui/workbench/common"
import { workspaceKeys, type WorkspaceOptions } from "../lib/collab-api"
import { formatRelativeTime } from "../lib/document-format"
import type { ConversationMode } from "./agent-inspector"

export function documentThreadsKey(workspaceId: string, docId: string, mode: ConversationMode) {
  return [...workspaceKeys(workspaceId), "threads", docId, mode]
}

export function useDocumentThreads(
  options: WorkspaceOptions,
  docId: string,
  mode: ConversationMode,
) {
  return useQuery({
    queryKey: documentThreadsKey(options.headers["X-Workspace-ID"], docId, mode),
    queryFn: async ({ signal }) =>
      (
        await listThreads({
          ...options,
          signal,
          query: { document_id: docId, agent_mode: mode, status: "active" },
        })
      ).data,
  })
}

export function deriveConversationTitle(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (!normalized) return "新对话"
  return normalized.length > 30 ? `${normalized.slice(0, 30)}…` : normalized
}

export function ConversationHistory({
  threads,
  threadId,
  onSelect,
}: {
  threads: ReturnType<typeof useDocumentThreads>
  threadId?: string
  onSelect: (id: string) => void
}) {
  return (
    <section aria-label="历史记录" className="min-h-0 flex-1 overflow-auto p-3">
      {threads.isPending || threads.isError ? (
        <QueryStatus
          pending={threads.isPending}
          error={threads.error}
          onRetry={() => void threads.refetch()}
        />
      ) : threads.data?.length ? (
        <ul className="space-y-1.5">
          {threads.data.map((item) => {
            const active = item.id === threadId
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSelect(item.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "border-[var(--accent-line)] bg-[var(--bg-subtle)] text-foreground"
                      : "border-transparent hover:border-[var(--line-subtle)] hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                    {item.title}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {formatRelativeTime(item.updated_at)}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="py-8 text-center text-xs text-muted-foreground">暂无历史记录</p>
      )}
    </section>
  )
}
