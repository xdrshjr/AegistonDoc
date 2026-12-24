import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useStream } from "@langchain/langgraph-sdk/react"
import type {
  CitationItem,
  CollabAgentState,
  DocumentFormat,
  InterruptPayload,
  OutlineDecision,
  StreamMessage,
  TodoItem,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import { StatusRing } from "@workspace/ui/components/icons"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Feedback, Field } from "@workspace/ui/workbench/common"
import {
  createCollabTransport,
  createHumanMessage,
  mergeStreamMessages,
  RejectedSubmission,
} from "../lib/collab-stream"
import { RichMessage } from "./rich-message"

export type ConversationMode = "chat" | "drafting"

type ConversationProps = {
  mode: ConversationMode
  documentFormat: DocumentFormat
  writable: boolean
  leaseToken?: string
}

const conversationCopy = {
  chat: {
    placeholder: "输入问题或写作需求",
    empty: "输入问题或写作需求，开始对话。",
  },
  drafting: {
    placeholder: "输入改稿要求",
    empty: "输入改稿要求，AI 会生成文档修订。",
  },
}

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
                  : `$$\n${item.latex_content}\n$$`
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
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                resume({
                  approved: true,
                  outline_markdown: outline.trim() || null,
                  feedback: feedback.trim() || null,
                  next_mode: null,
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

function ChatComposer({
  mode,
  documentFormat,
  leaseToken,
  value,
  disabled,
  submitDisabled,
  onChange,
  onSubmit,
}: Omit<ConversationProps, "writable"> & {
  value: string
  disabled?: boolean
  submitDisabled?: boolean
  onChange: (value: string) => void
  onSubmit: () => void
}) {
  const hintId = useId()
  const unsupported = mode === "drafting" && documentFormat !== "docx"
  const canSubmit = !disabled && !submitDisabled && !unsupported
  const hint = unsupported
    ? "改稿仅支持 DOCX 文档。"
    : mode === "drafting" && !leaseToken
      ? "获取编辑锁后，修订会自动写入文档。当前生成的修订会暂存于「审阅」。"
      : undefined
  return (
    <form
      className="grid shrink-0 gap-2 border-t border-[var(--line-panel)] p-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSubmit) onSubmit()
      }}
    >
      {hint && (
        <p id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      <Textarea
        aria-label="对话输入"
        aria-describedby={hint ? hintId : undefined}
        placeholder={conversationCopy[mode].placeholder}
        value={value}
        rows={3}
        maxLength={50000}
        disabled={disabled || unsupported}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            canSubmit
          ) {
            event.preventDefault()
            onSubmit()
          }
        }}
      />
      <Button size="sm" type="submit" disabled={!canSubmit}>
        发送
      </Button>
    </form>
  )
}

export function EmptyChat({
  mode,
  documentFormat,
  writable,
  leaseToken,
  busy,
  error,
  onSend,
}: ConversationProps & {
  busy: boolean
  error: unknown
  onSend: (text: string) => Promise<boolean>
}) {
  const [draft, setDraft] = useState("")

  async function submit() {
    const text = draft.trim()
    if (!writable || !text || busy) return
    const ok = await onSend(text)
    if (ok) setDraft("")
  }

  return (
    <section aria-label="AI 助手" className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-auto p-3">
        <Feedback error={error} />
        <p className="py-8 text-center text-xs text-muted-foreground">
          {writable ? conversationCopy[mode].empty : "暂无对话记录。"}
        </p>
      </div>
      {writable && (
        <ChatComposer
          mode={mode}
          documentFormat={documentFormat}
          leaseToken={leaseToken}
          value={draft}
          disabled={busy}
          submitDisabled={!draft.trim() || busy}
          onChange={setDraft}
          onSubmit={() => void submit()}
        />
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

function latestMessageScrollTop(log: HTMLDivElement, list: HTMLOListElement | null) {
  const max = Math.max(0, log.scrollHeight - log.clientHeight)
  if (!list) return max
  const bottom = list.getBoundingClientRect().bottom - log.getBoundingClientRect().top
  return Math.max(0, Math.min(max, log.scrollTop + bottom - log.clientHeight))
}

export function AgentInspector({
  workspaceId,
  threadId,
  docId,
  mode,
  active,
  documentFormat,
  writable,
  leaseToken,
  initialMessage,
  onInitialMessageConsumed,
  onState,
  onBusy,
  onCommitted,
  onFormatCitation,
}: ConversationProps & {
  workspaceId: string
  threadId: string
  docId: string
  active: boolean
  initialMessage?: { message: StreamMessage }
  onInitialMessageConsumed?: () => void
  onState?: (state: CollabAgentState) => void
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
  const [draft, setDraft] = useState("")
  const logRef = useRef<HTMLDivElement>(null)
  const messagesRef = useRef<HTMLOListElement>(null)
  const followLatest = useRef(true)
  const scrollOffset = useRef(0)
  const [runSubmission, setRunSubmission] = useState(false)
  const [sidecarRun, setSidecarRun] = useState(false)
  const sidecarRef = useRef(false)
  function updateSidecar(active: boolean) {
    sidecarRef.current = active
    setSidecarRun(active)
  }
  function finished() {
    if (sidecarRef.current) onCommitted()
    setRunSubmission(false)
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
      if (data instanceof RejectedSubmission) {
        mutate((state) => ({ ...state, messages: data.messages }))
        setDraft((current) => current || data.draft)
        return
      }
      if (
        typeof data !== "object" ||
        !data ||
        !("collabMessages" in data) ||
        !Array.isArray(data.collabMessages)
      )
        return
      const incoming = data.collabMessages as StreamMessage[]
      if (!incoming.length) return
      mutate((state) => ({
        ...state,
        messages: mergeStreamMessages(state.messages ?? [], incoming),
      }))
    },
  })
  const values = stream.values
  const messages = values.messages ?? []
  const interrupt = values.interrupt

  function submitMessage(message: StreamMessage) {
    followLatest.current = true
    setRunSubmission(true)
    updateSidecar(false)
    void stream.submit(
      { messages: [message] },
      {
        context: {
          document_id: docId,
          agent_mode: mode,
          commit_mode: "live_preview",
          lease_token: leaseToken,
        },
        optimisticValues: { ...values, messages: mergeStreamMessages(messages, [message]) },
      },
    )
  }

  const startStream = useEffectEvent(() => {
    if (initialMessage) {
      onInitialMessageConsumed?.()
      submitMessage(initialMessage.message)
    } else {
      restoreThread()
    }
  })
  function restoreThread(optimisticValues?: CollabAgentState) {
    setRunSubmission(false)
    updateSidecar(false)
    void stream.submit(undefined, { optimisticValues })
  }
  const stop = useEffectEvent(() => void stream.stop())
  const report = useEffectEvent((state: CollabAgentState) => onState?.(state))
  const reportBusy = useEffectEvent(onBusy)
  const reconnectOnline = useEffectEvent(() => {
    if (stream.error && !stream.isLoading) restoreThread(values)
  })
  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (active) startStream()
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
  // Checkpoint reads and replay share the stream's loading state with submitted runs.
  const sidecarBusy = stream.isLoading && sidecarRun
  const runBusy = stream.isLoading && (runSubmission || sidecarRun)
  useLayoutEffect(() => {
    reportBusy(runBusy, sidecarBusy)
  }, [runBusy, sidecarBusy])

  useLayoutEffect(() => {
    const log = logRef.current
    if (!active || !log) return
    log.scrollTop = followLatest.current
      ? latestMessageScrollTop(log, messagesRef.current)
      : scrollOffset.current
  }, [active, values.messages, values.citations, stream.isLoading])

  function send() {
    if (!writable || !draft.trim() || stream.isLoading || interrupt) return
    const message = createHumanMessage(draft.trim())
    setDraft("")
    submitMessage(message)
  }

  function resume(decision: OutlineDecision) {
    if (!writable || stream.isLoading || !interrupt) return
    setRunSubmission(true)
    updateSidecar(false)
    void stream.submit(null, {
      context: { commit_mode: "live_preview", lease_token: leaseToken },
      command: { resume: decision },
      optimisticValues: values,
    })
  }

  const hasContent =
    messages.length > 0 ||
    Boolean(values.todos?.length) ||
    Boolean(values.citations?.length) ||
    Boolean(interrupt)

  return (
    <section aria-label="AI 助手" className="flex min-h-0 flex-1 flex-col">
      <div
        ref={logRef}
        className="min-h-0 flex-1 space-y-4 overflow-auto p-3"
        onScroll={(event) => {
          const log = event.currentTarget
          if (!active || !log.clientHeight) return
          scrollOffset.current = log.scrollTop
          followLatest.current =
            Math.abs(latestMessageScrollTop(log, messagesRef.current) - log.scrollTop) < 48
        }}
      >
        <Feedback error={stream.error} onRetry={() => restoreThread(values)} />
        {values.kb_degraded_reason && (
          <p
            role="status"
            className="rounded border border-[var(--line-panel)] bg-[var(--bg-subtle)] p-2 text-[13px]"
          >
            知识库降级 · {values.kb_degraded_reason}
          </p>
        )}
        {values.todos?.length ? <TodoList todos={values.todos} /> : null}
        {!hasContent && !stream.isLoading && !stream.error && (
          <p className="py-8 text-center text-xs text-muted-foreground">
            {writable ? conversationCopy[mode].empty : "暂无对话记录。"}
          </p>
        )}
        {messages.length > 0 ? (
          <ol ref={messagesRef} aria-label="对话消息" className="space-y-3">
            {messages.map((message, index) => {
              const isHuman = message.type === "human"
              return (
                <li
                  key={message.id ?? index}
                  className={
                    isHuman
                      ? "space-y-1 rounded-md border border-[var(--line-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                      : "space-y-1 border-b border-[var(--line-subtle)] pb-3 last:border-b-0"
                  }
                >
                  <p className="text-xs font-medium text-muted-foreground">
                    {isHuman ? "你" : "AI 助手"}
                  </p>
                  <RichMessage
                    text={messageText(message.content)}
                    streaming={stream.isLoading && !isHuman && index === messages.length - 1}
                  />
                </li>
              )
            })}
          </ol>
        ) : null}
        {values.citations?.length ? (
          <details className="rounded-md border border-[var(--line-subtle)] px-2.5 py-1.5">
            <summary className="cursor-pointer text-xs text-muted-foreground">
              参考引文（{values.citations.length} 条）
            </summary>
            <div className="pt-2">
              <CitationCards items={values.citations} onFormat={onFormatCitation} />
            </div>
          </details>
        ) : null}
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
        <ChatComposer
          mode={mode}
          documentFormat={documentFormat}
          leaseToken={leaseToken}
          value={draft}
          disabled={Boolean(interrupt)}
          submitDisabled={!draft.trim() || stream.isLoading || Boolean(interrupt)}
          onChange={setDraft}
          onSubmit={send}
        />
      )}
    </section>
  )
}
