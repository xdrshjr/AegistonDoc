import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useStream } from "@langchain/langgraph-sdk/react"
import type {
  AgentMode,
  CitationItem,
  CollabAgentState,
  CommitMode,
  InterruptPayload,
  OutlineDecision,
  StreamMessage,
  TodoItem,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import { StatusRing } from "@workspace/ui/components/icons"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Feedback, Field, Select } from "@workspace/ui/phase2/common"
import { createCollabTransport, mergeStreamMessages } from "../lib/collab-stream"
import { RichMessage } from "./rich-message"

const modes: Record<AgentMode, string> = {
  planner: "主控规划",
  research: "文献调研",
  drafting: "文稿编制",
  review: "三维审校",
  chat: "自由对话",
}

const nextModes = ["research", "drafting", "review", "chat"] as const

const status = {
  pending: ["todo", "待办"],
  in_progress: ["progress", "进行中"],
  completed: ["done", "已完成"],
  cancelled: ["blocked", "已取消"],
} as const

function TodoList({ todos }: { todos: TodoItem[] }) {
  return (
    <section aria-label="任务进度" className="space-y-2 border-b border-[var(--line-subtle)] pb-3">
      <h3 className="text-[13px] font-medium">任务进度</h3>
      <ul className="space-y-2">
        {todos.map((todo) => {
          const [ring, label] = status[todo.status]
          return (
            <li key={todo.id} className="flex items-center gap-2 text-[13px]">
              <StatusRing state={ring} />
              <span className="flex-1">{todo.title}</span>
              <span className="text-xs text-muted-foreground">{label}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export function CitationCards({
  items,
  onFormat,
}: {
  items: CitationItem[]
  onFormat?: (item: CitationItem) => void
}) {
  if (!items.length) return null
  return (
    <ul aria-label="引文证据" className="space-y-2">
      {items.map((item) => (
        <li
          key={`${item.document_id}-${item.chunk_id}-${item.index}`}
          className="space-y-1 border-l-2 border-[var(--line-control)] pl-2"
        >
          <p className="text-[13px] font-medium">
            [{item.index}] {item.document_title}
          </p>
          <p className="text-xs text-muted-foreground">
            第 {item.page_no} 页 {item.section_path && `· ${item.section_path}`}
          </p>
          <blockquote>
            <RichMessage text={item.quote} />
          </blockquote>
          {onFormat && <Action onClick={() => onFormat(item)}>格式化引用</Action>}
          {item.latex_content && (
            <RichMessage
              text={
                item.latex_content.startsWith("$")
                  ? item.latex_content
                  : `$$${item.latex_content}$$`
              }
            />
          )}
        </li>
      ))}
    </ul>
  )
}

function OutlineCard({
  interrupt,
  busy,
  writable,
  resume,
}: {
  interrupt: InterruptPayload
  busy: boolean
  writable: boolean
  resume: (decision: OutlineDecision) => void
}) {
  const [outline, setOutline] = useState(interrupt.outline_markdown ?? "")
  const [feedback, setFeedback] = useState("")
  const [nextMode, setNextMode] = useState<OutlineDecision["next_mode"]>(null)
  return (
    <section
      aria-label="大纲人工确认"
      className="space-y-3 rounded-md border border-[var(--line-panel)] bg-[var(--bg-subtle)] p-3"
    >
      <h3 className="text-sm font-semibold">
        {interrupt.kind === "outline_confirm" ? "确认大纲" : interrupt.title}
      </h3>
      <p className="text-[13px] text-muted-foreground">{interrupt.summary}</p>
      <RichMessage text={outline} />
      {writable && (
        <>
          <Field label="大纲 Markdown">
            <Textarea
              rows={5}
              value={outline}
              maxLength={50000}
              onChange={(event) => setOutline(event.target.value)}
            />
          </Field>
          <Field label="反馈意见">
            <Textarea
              rows={2}
              value={feedback}
              maxLength={50000}
              onChange={(event) => setFeedback(event.target.value)}
            />
          </Field>
          <Field label="后续推进模式">
            <Select
              value={nextMode ?? ""}
              onChange={(event) =>
                setNextMode(nextModes.find((mode) => mode === event.target.value) ?? null)
              }
            >
              <option value="">完成当前规划</option>
              {nextModes.map((mode) => (
                <option value={mode} key={mode}>
                  {modes[mode]}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                resume({
                  approved: true,
                  outline_markdown: outline.trim() || null,
                  feedback: feedback.trim() || null,
                  next_mode: nextMode,
                })
              }
            >
              确认并继续
            </Button>
            <Action
              disabled={busy}
              onClick={() => resume({ approved: false, feedback: feedback.trim() || null })}
            >
              驳回 / 取消
            </Action>
          </div>
        </>
      )}
    </section>
  )
}

function messageText(content: StreamMessage["content"]) {
  if (typeof content === "string") return content
  return content
    .map((block) =>
      typeof block === "string" ? block : typeof block.text === "string" ? block.text : "",
    )
    .join("")
}

export function AgentInspector({
  workspaceId,
  threadId,
  docId,
  writable,
  leaseToken,
  dirty,
  onState,
  onBusy,
  onCommitted,
  onFormatCitation,
}: {
  workspaceId: string
  threadId: string
  docId: string
  writable: boolean
  leaseToken?: string
  dirty: boolean
  onState: (state: CollabAgentState) => void
  onBusy: (busy: boolean, sidecar: boolean) => void
  onCommitted: () => void
  onFormatCitation?: (item: CitationItem) => void
}) {
  const auth = useAuthClient()
  const transport = useMemo(
    () => createCollabTransport(auth, workspaceId, threadId, !writable),
    [auth, workspaceId, threadId, writable],
  )
  const [initial, setInitial] = useState<CollabAgentState>({})
  const [mode, setMode] = useState<AgentMode>()
  const [commit, setCommit] = useState<CommitMode>("live_preview")
  const [draft, setDraft] = useState("")
  const logRef = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const [sidecarRun, setSidecarRun] = useState(false)
  const sidecarRef = useRef(false)
  function updateSidecar(active: boolean) {
    sidecarRef.current = active
    setSidecarRun(active)
  }
  function finished() {
    if (sidecarRef.current) onCommitted()
    updateSidecar(false)
  }
  const stream = useStream<CollabAgentState>({
    threadId,
    transport,
    initialValues: initial,
    onFinish(snapshot) {
      setInitial(snapshot.values)
      finished()
    },
    onError: finished,
    onMetadataEvent(data) {
      if (typeof data === "object" && data && "commit_mode" in data)
        updateSidecar(data.commit_mode === "sidecar_commit")
    },
    onCustomEvent(data, { mutate }) {
      if (
        typeof data !== "object" ||
        !data ||
        !("collabMessages" in data) ||
        !Array.isArray(data.collabMessages)
      )
        return
      mutate((state) => ({
        ...state,
        messages: mergeStreamMessages(state.messages ?? [], data.collabMessages as StreamMessage[]),
      }))
    },
  })
  const values = stream.values
  const activeMode = mode ?? values.agent_mode ?? "chat"
  const interrupt = values.interrupt
  const activeCommit = writable && leaseToken && !dirty ? commit : "live_preview"
  const restore = useEffectEvent(() => void stream.submit(undefined))
  const stop = useEffectEvent(() => void stream.stop())
  const report = useEffectEvent(onState)
  const reportBusy = useEffectEvent(onBusy)
  const reconnectOnline = useEffectEvent(() => {
    if (stream.error && !stream.isLoading) restore()
  })
  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (active) restore()
    })
    window.addEventListener("online", reconnectOnline)
    return () => {
      active = false
      window.removeEventListener("online", reconnectOnline)
      stop()
    }
  }, [transport])
  useEffect(() => {
    if (Object.keys(values).length) report(values)
  }, [values])
  useEffect(() => {
    reportBusy(stream.isLoading, sidecarRun)
  }, [stream.isLoading, sidecarRun])

  useLayoutEffect(() => {
    const log = logRef.current
    if (log && followLatest.current) log.scrollTop = log.scrollHeight
  }, [values.messages, stream.isLoading])

  function send() {
    if (!writable || !draft.trim() || stream.isLoading || interrupt) return
    const message: StreamMessage = {
      id: crypto.randomUUID?.(),
      type: "human",
      content: draft.trim(),
    }
    setDraft("")
    updateSidecar(activeCommit === "sidecar_commit")
    void stream.submit(
      { messages: [message] },
      {
        context: {
          document_id: docId,
          agent_mode: activeMode,
          commit_mode: activeCommit,
          lease_token: leaseToken,
        },
        optimisticValues: (state) => ({ messages: [...(state.messages ?? []), message] }),
      },
    )
  }

  function resume(decision: OutlineDecision) {
    if (!writable || stream.isLoading || !interrupt) return
    updateSidecar(activeCommit === "sidecar_commit")
    void stream.submit(null, {
      context: { commit_mode: activeCommit, lease_token: leaseToken },
      command: { resume: decision },
    })
  }

  return (
    <section aria-label="AI 助手" className="flex min-h-0 flex-1 flex-col">
      <div className="grid grid-cols-2 gap-2 border-b border-[var(--line-panel)] px-3 py-2">
        <Field label="助手模式">
          <Select
            value={activeMode}
            disabled={stream.isLoading || Boolean(interrupt) || !writable}
            onChange={(event) => setMode(event.target.value as AgentMode)}
          >
            {Object.entries(modes).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        {writable && (
          <Field label="文稿提交方式">
            <Select
              value={activeCommit}
              disabled={stream.isLoading || !leaseToken || dirty}
              onChange={(event) => setCommit(event.target.value as CommitMode)}
            >
              <option value="live_preview">在线预览</option>
              <option value="sidecar_commit">后台落盘</option>
            </Select>
          </Field>
        )}
      </div>
      <div
        ref={logRef}
        className="min-h-0 flex-1 space-y-4 overflow-auto p-3"
        onScroll={(event) => {
          const log = event.currentTarget
          followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 48
        }}
      >
        <Feedback
          error={stream.error}
          onRetry={() => {
            updateSidecar(false)
            void stream.submit(undefined, { optimisticValues: values })
          }}
        />
        {values.kb_degraded_reason && (
          <p
            role="status"
            className="rounded border border-[var(--line-panel)] bg-[var(--bg-subtle)] p-2 text-[13px]"
          >
            知识库降级 · {values.kb_degraded_reason}
          </p>
        )}
        {values.todos?.length ? <TodoList todos={values.todos} /> : null}
        <ol aria-label="对话消息" className="space-y-4">
          {values.messages?.map((message, index) => (
            <li
              key={message.id ?? index}
              className="space-y-1 border-b border-[var(--line-subtle)] pb-3"
            >
              <p className="text-xs font-medium text-muted-foreground">
                {message.type === "human" ? "你" : "AI 助手"}
              </p>
              <RichMessage text={messageText(message.content)} />
            </li>
          ))}
        </ol>
        <CitationCards items={values.citations ?? []} onFormat={onFormatCitation} />
        {interrupt && (
          <OutlineCard
            key={JSON.stringify(interrupt)}
            interrupt={interrupt}
            busy={stream.isLoading}
            writable={writable}
            resume={resume}
          />
        )}
        {stream.isLoading && (
          <p role="status" className="text-xs text-muted-foreground">
            正在接收对话…
          </p>
        )}
      </div>
      {writable && (
        <form
          className="grid gap-2 border-t border-[var(--line-panel)] p-3"
          onSubmit={(event) => {
            event.preventDefault()
            send()
          }}
        >
          <Textarea
            aria-label="对话输入"
            placeholder="输入协作指令"
            value={draft}
            rows={3}
            maxLength={50000}
            disabled={Boolean(interrupt)}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            size="sm"
            type="submit"
            disabled={!draft.trim() || stream.isLoading || Boolean(interrupt)}
          >
            发送
          </Button>
        </form>
      )}
    </section>
  )
}
