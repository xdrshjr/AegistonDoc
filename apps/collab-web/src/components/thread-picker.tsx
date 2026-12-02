import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createThread, listThreads, type ThreadInfo } from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Action,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/phase2/common"
import { workspaceKeys, type WorkspaceOptions } from "../lib/collab-api"

export function useDocumentThreads(options: WorkspaceOptions, docId?: string) {
  return useQuery({
    queryKey: [...workspaceKeys(options.headers["X-Workspace-ID"]), "threads", docId],
    enabled: Boolean(docId),
    queryFn: async ({ signal }) =>
      (await listThreads({ ...options, signal, query: { document_id: docId, status: "active" } }))
        .data,
  })
}

export function ThreadPicker({
  options,
  docId,
  threads,
  threadId,
  writable,
  select,
}: {
  options: WorkspaceOptions
  docId: string
  threads: ReturnType<typeof useDocumentThreads>
  threadId?: string
  writable: boolean
  select: (id: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState("")
  const action = useAction()
  const cache = useQueryClient()
  return (
    <section
      aria-label="对话线程"
      className="shrink-0 border-b border-[var(--line-subtle)] px-2.5 py-2"
    >
      <div className="flex items-center gap-2">
        {threads.data?.length ? (
          <Select
            aria-label="切换对话线程"
            className="h-7 min-w-0 flex-1 truncate"
            value={threadId ?? ""}
            onChange={(event) => select(event.target.value)}
          >
            {threads.data.map((item) => (
              <option value={item.id} key={item.id}>
                {item.title}
              </option>
            ))}
          </Select>
        ) : threads.isSuccess ? (
          <p className="flex-1 text-xs text-muted-foreground">此文档暂无对话线程</p>
        ) : (
          <div className="min-w-0 flex-1 [&>[role=status]]:p-0">
            <QueryStatus
              pending={threads.isPending}
              error={threads.error}
              onRetry={() => void threads.refetch()}
            />
          </div>
        )}
        {writable && (
          <Action
            aria-label="新建线程"
            className="shrink-0"
            onClick={() => {
              setTitle("")
              action.reset()
              setCreating(true)
            }}
          >
            新建线程
          </Action>
        )}
      </div>
      {writable && creating && (
        <Modal title="新建对话线程" close={() => !action.busy && setCreating(false)}>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (!title.trim() || !writable) return
              void action.run(async () => {
                const { data } = await createThread({
                  ...options,
                  body: { title: title.trim(), document_id: docId, agent_mode: "chat" },
                })
                cache.setQueryData<ThreadInfo[]>(
                  [...workspaceKeys(options.headers["X-Workspace-ID"]), "threads", docId],
                  (items = []) => [data, ...items],
                )
                select(data.id)
                setCreating(false)
              })
            }}
          >
            <Field label="线程名称">
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={255}
                required
              />
            </Field>
            <Feedback error={action.error} />
            <Button type="submit" disabled={action.busy || !title.trim()}>
              创建线程
            </Button>
          </form>
        </Modal>
      )}
    </section>
  )
}
