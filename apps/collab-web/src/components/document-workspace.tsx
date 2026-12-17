import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import {
  createThread,
  exportDocument,
  getDocument,
  type CitationItem,
  type CollabAgentState,
  type DocumentFormat,
  type DocumentInfo,
  type StreamMessage,
  type ThreadInfo,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Icons } from "@workspace/ui/components/icons"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import { Action, Feedback, QueryStatus, useAction } from "@workspace/ui/workbench/common"
import {
  documentDetailKey,
  documentListKey,
  documentOptions,
  downloadDocx,
  downloadExport,
  formatNames,
  readSession,
  uploadDocx,
  workspaceKeys,
  writeSession,
  type WorkspaceOptions,
} from "../lib/collab-api"
import { inspectDocument } from "@workspace/docx-agent-bridge"
import type { CitationRecord } from "../lib/citations"
import { createHumanMessage } from "../lib/collab-stream"
import { applyTrackedOp } from "../lib/document-review"
import { useDocumentReview } from "../lib/use-document-review"
import { useDocumentLease } from "../lib/use-document-lease"
import { AgentInspector, EmptyChat, type ConversationMode } from "./agent-inspector"
import { ReviewInspector } from "./review-inspector"
import {
  ConversationHistory,
  deriveConversationTitle,
  documentThreadsKey,
  useDocumentThreads,
} from "./thread-picker"

const OnlineDocx = lazy(() => import("./online-docx"))
const CitationPanel = lazy(() => import("./citation-panel"))
const formats = [
  ["docx", "Word (.docx)"],
  ["markdown", "Markdown (.md)"],
  ["latex", "LaTeX (.tex)"],
] as const
const emptyState: CollabAgentState = {}

type ConversationActivity = { busy: boolean; sidecarBusy: boolean; creating: boolean }
const idleConversation: ConversationActivity = { busy: false, sidecarBusy: false, creating: false }
type ConversationState = { threadId: string; state: CollabAgentState }

export function DocumentWorkspace({
  document,
  topbarActions,
  options,
  writable,
  onDirty,
}: {
  document: DocumentInfo
  topbarActions?: ReactNode
  options: WorkspaceOptions
  writable: boolean
  onDirty: (dirty: boolean) => void
}) {
  const { store } = useAuthClient()
  const user = store((state) => state.user)
  const workspaceId = options.headers["X-Workspace-ID"]
  const docId = document.id
  const conversationKey = `${user?.id}:${workspaceId}:${docId}`
  const appliedKey = `collab-doc-ops:${user?.id}:${workspaceId}:${docId}`
  const cache = useQueryClient()
  const [editor, connect] = useState<DocxEditorInstance | null>(null)
  const [dirty, setDirty] = useState(false)
  const mutationVersion = useRef(0)
  const version = useRef(document.version)
  const [draftingAgent, setDraftingAgent] = useState<ConversationState>()
  const [chatActivity, setChatActivity] = useState(idleConversation)
  const [draftingActivity, setDraftingActivity] = useState(idleConversation)
  const [tab, setTab] = useState<ConversationMode | "review" | "citations">("chat")
  const [citations, setCitations] = useState<CitationRecord[]>([])
  const [citationOpened, setCitationOpened] = useState(false)
  function selectTab(next: unknown) {
    if (next !== "chat" && next !== "drafting" && next !== "review" && next !== "citations") return
    if (next === "citations") setCitationOpened(true)
    setTab(next)
  }
  function addCitations(entries: CitationRecord[]) {
    setCitations((previous) => [
      ...new Map([...previous, ...entries].map((entry) => [String(entry.id), entry])).values(),
    ])
  }
  const [collapsed, setCollapsed] = useState(false)
  const [mobileInspector, setMobileInspector] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [editingMode, setEditingMode] = useState<"edit" | "suggesting">("edit")
  const [notice, setNotice] = useState<string>()
  const task = useAction()
  const contentKey = [...workspaceKeys(workspaceId), "docx", docId]
  const content = useQuery({
    queryKey: contentKey,
    enabled: document.format === "docx",
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async ({ signal }) => ({
      source: document.storage_key
        ? await downloadDocx(options, docId, signal)
        : ("blank" as const),
      version: document.version,
    }),
  })
  const state = draftingAgent?.state.active_doc_id === docId ? draftingAgent.state : emptyState
  const sidecarBusy = chatActivity.sidecarBusy || draftingActivity.sidecarBusy
  const conversationsBusy =
    chatActivity.busy || draftingActivity.busy || chatActivity.creating || draftingActivity.creating

  function updateDocumentCache(data: DocumentInfo) {
    cache.setQueryData<DocumentInfo[]>(documentListKey(workspaceId), (items) =>
      items?.map((item) => (item.id === docId ? data : item)),
    )
    cache.setQueryData<DocumentInfo>(documentDetailKey(workspaceId, docId), (cached) =>
      cached ? data : undefined,
    )
  }

  async function refreshDocument() {
    const controller = new AbortController()
    const { data } = await getDocument(documentOptions(options, docId))
    const loadedVersion = Math.max(content.data?.version ?? 0, version.current)
    if (data.version <= loadedVersion) return
    if (dirty) throw new Error("服务端已有新版本。请保留当前改动，并重新打开文档后继续编辑。")
    const source = data.storage_key
      ? await downloadDocx(options, docId, controller.signal)
      : "blank"
    review.resetVersion(data.version)
    version.current = data.version
    cache.setQueryData(contentKey, { source, version: data.version })
    updateDocumentCache(data)
  }

  const lease = useDocumentLease(options, docId, writable)
  if ((!writable || !lease.token) && editingMode !== "edit") setEditingMode("edit")
  const canEdit = Boolean(lease.token && editor && !sidecarBusy)
  const markDirty = () => {
    mutationVersion.current++
    setDirty(true)
  }
  const review = useDocumentReview({
    editor,
    options,
    docId,
    threadId: draftingAgent?.threadId,
    appliedKey,
    version: document.version,
    canEdit,
    busy: task.busy,
    visible: tab === "review",
    candidates: state.pending_doc_ops,
    markDirty,
    notify: setNotice,
  })
  const reportDirty = useEffectEvent(onDirty)
  // Publish the navigation guard before the page can handle another click.
  useLayoutEffect(() => {
    reportDirty(dirty || task.busy || review.busy || sidecarBusy || conversationsBusy)
  }, [dirty, task.busy, review.busy, sidecarBusy, conversationsBusy])
  useEffect(() => {
    if (!dirty) return
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener("beforeunload", beforeUnload)
    return () => window.removeEventListener("beforeunload", beforeUnload)
  }, [dirty])

  function locate(paraId: string) {
    if (!editor) return
    const anchor = { paraId }
    if (editor.scrollToAnchor(anchor)) {
      editor.highlightAnchor(anchor)
      setNotice(`已定位段落 ${paraId}`)
      setMobileInspector(false)
    } else {
      setNotice(`无法定位段落 ${paraId}`)
    }
  }

  async function save() {
    const token = lease.currentToken()
    if (!writable || !token || !editor || !canEdit) return
    setNotice(undefined)
    await task.run(async () => {
      const revision = mutationVersion.current
      const bytes = await editor.save()
      const updated = await uploadDocx(options, docId, bytes, token)
      version.current = updated.version
      review.persistVersion(updated.version)
      updateDocumentCache(updated)
      if (revision === mutationVersion.current) setDirty(false)
      setNotice("文档已保存")
    })
  }

  const canInsertCitation = writable && canEdit && !task.busy && !review.busy
  function insertCitation(lines: string[], bibliography: boolean) {
    if (!editor || !canInsertCitation || !lease.currentToken())
      throw new Error("请先取得 DOCX 编辑锁")
    const paragraphs = inspectDocument(editor).paragraphs
    const caret = editor.getSelectionRange?.()?.head
    const selected = paragraphs.find((item) => item.para_id === caret?.blockId)
    const last = paragraphs.findLast((item) => !item.table_id)
    const anchor = (bibliography ? last : (selected ?? last))?.para_id
    if (!anchor) throw new Error("未找到可插入的文档段落")
    for (const text of [...lines].reverse()) {
      applyTrackedOp(editor, {
        op: "insert_paragraph",
        op_id: crypto.randomUUID(),
        para_id: anchor,
        position: "after",
        text,
      })
      markDirty()
    }
  }

  async function formatResearchCitation(item: CitationItem) {
    try {
      const { citationFromItem } = await import("../lib/citations")
      addCitations([citationFromItem(item)])
      selectTab("citations")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "当前无法加载引文管理")
    }
  }

  const publicLease = lease.status

  return (
    <>
      <TopbarContent
        actions={
          <>
            {topbarActions}
            <Action
              className="hidden xl:inline-flex"
              aria-expanded={!collapsed}
              aria-controls="collab-inspector"
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? "展开检查器" : "折叠检查器"}
            </Action>
            <Action
              ref={toggleRef}
              className="xl:hidden"
              aria-expanded={mobileInspector}
              aria-controls="collab-inspector"
              onClick={() => setMobileInspector(!mobileInspector)}
            >
              检查器
            </Action>
          </>
        }
      />
      <section
        aria-label="文稿编辑器"
        className="flex min-h-0 min-w-0 flex-col overflow-hidden"
        onKeyDown={(event) => {
          if (
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            event.key.toLowerCase() === "s"
          ) {
            event.preventDefault()
            if (writable && canEdit && !task.busy && !review.busy) void save()
          }
        }}
      >
        <header className="relative z-40 flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--line-panel)] bg-[var(--bg-panel)] px-4">
          <h2 className="sr-only">{document.title}</h2>
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`size-[5px] shrink-0 rounded-full ${
                lease.expired
                  ? "bg-[var(--status-danger)]"
                  : dirty
                    ? "bg-[var(--status-warning)]"
                    : lease.token
                      ? "bg-[var(--status-success)]"
                      : "bg-[var(--fg-tertiary)]"
              }`}
            />
            <p className="truncate text-xs text-muted-foreground tabular-nums">
              {!writable ? "只读访问" : lease.token ? "编辑锁已获取" : "只读预览"}
              {dirty && " · 未保存"}
              {lease.expired && " · 租约已失效"}
              {publicLease
                ? ` · ${publicLease.holder_username}${publicLease.holder_type === "agent" ? "（AI）" : ""} · 到期 ${new Date(publicLease.expires_at).toLocaleTimeString()}`
                : " · 无活动租约"}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {writable && document.format === "docx" && (
              <>
                {canEdit && (
                  <div
                    role="group"
                    aria-label="编辑模式"
                    className="flex h-8 items-center rounded-[6px] border border-[var(--line-panel)] bg-[var(--bg-subtle)] p-0.5"
                  >
                    {(["edit", "suggesting"] as const).map((mode) => (
                      <Button
                        key={mode}
                        variant="ghost"
                        size="xs"
                        aria-pressed={editingMode === mode}
                        className="h-[26px] rounded-[4px] text-muted-foreground hover:text-foreground aria-pressed:bg-[var(--bg-panel)] aria-pressed:text-foreground aria-pressed:shadow-[var(--shadow-control)]"
                        onClick={() => setEditingMode(mode)}
                      >
                        {mode === "edit" ? "编辑" : "建议"}
                      </Button>
                    ))}
                  </div>
                )}
                {lease.token ? (
                  <Action
                    size="sm"
                    disabled={lease.busy || task.busy || review.busy || sidecarBusy}
                    onClick={() => void lease.release()}
                  >
                    释放编辑锁
                  </Action>
                ) : (
                  <Action
                    size="sm"
                    disabled={lease.busy || lease.pending || !content.isSuccess}
                    onClick={() => void lease.acquire(refreshDocument)}
                  >
                    获取编辑锁
                  </Action>
                )}
              </>
            )}
            {document.storage_key && document.format === "docx" && (
              <DropdownMenu>
                <DropdownMenuTrigger disabled={task.busy} render={<Action size="sm" />}>
                  <Icons.Download />
                  导出
                  <Icons.ChevronDown />
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  {formats.map(([format, label]) => (
                    <DropdownMenuItem
                      key={format}
                      onClick={() =>
                        void task.run(async () => {
                          const { data } = await exportDocument({
                            ...documentOptions(options, docId),
                            body: { target_format: format },
                          })
                          downloadExport(document.title, format, data)
                        })
                      }
                    >
                      {label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {writable && document.format === "docx" && (
              <Button
                size="sm"
                disabled={!canEdit || task.busy || review.busy}
                onClick={() => void save()}
              >
                保存文档
              </Button>
            )}
          </div>
        </header>
        <Feedback error={lease.error} onRetry={() => void lease.retry()} />
        <Feedback error={task.error} />
        {notice && (
          <p
            role="status"
            className="border-b border-[var(--line-subtle)] px-4 py-1 text-xs text-muted-foreground"
          >
            {notice}
          </p>
        )}
        {document.format !== "docx" ? (
          <p className="p-4 text-sm text-muted-foreground">
            当前文档为 {formatNames[document.format]}。在线编辑需要 DOCX 文档。
          </p>
        ) : (
          <QueryStatus
            pending={content.isPending}
            error={content.error}
            onRetry={() => void content.refetch()}
          />
        )}
        {content.data && (
          <Suspense fallback={<QueryStatus pending error={null} />}>
            <OnlineDocx
              key={content.data.version}
              source={content.data.source}
              editingMode={editingMode}
              author={user?.display_name ?? user?.username ?? "编辑者"}
              readOnly={!writable || !lease.token || sidecarBusy || task.busy}
              connect={connect}
              onChange={markDirty}
            />
          </Suspense>
        )}
      </section>
      <section
        id="collab-inspector"
        aria-label="检查器"
        className={`collab-inspector flex min-h-0 min-w-0 flex-col overflow-hidden border-l border-[var(--line-panel)] bg-[var(--bg-panel)] ${collapsed ? "collab-inspector-collapsed" : ""} ${mobileInspector ? "collab-inspector-open" : ""}`}
        onKeyDown={(event) => {
          if (event.key === "Escape" && mobileInspector) {
            setMobileInspector(false)
            toggleRef.current?.focus()
          }
        }}
      >
        <Tabs
          value={tab}
          onValueChange={selectTab}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="flex min-h-11 shrink-0 items-center justify-between gap-1 border-b border-[var(--line-panel)] px-2.5">
            <TabsList variant="topbar">
              <TabsTrigger variant="topbar" value="chat">
                对话
              </TabsTrigger>
              <TabsTrigger variant="topbar" value="drafting">
                改稿
              </TabsTrigger>
              <TabsTrigger variant="topbar" value="review">
                审阅
              </TabsTrigger>
              <TabsTrigger variant="topbar" value="citations">
                引文
              </TabsTrigger>
            </TabsList>
            <Action
              className="xl:hidden"
              aria-label="关闭检查器"
              onClick={() => {
                setMobileInspector(false)
                toggleRef.current?.focus()
              }}
            >
              <Icons.Close />
            </Action>
          </div>
          <TabsContent
            value="chat"
            keepMounted
            className="mt-0 flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
          >
            <ConversationPane
              key={conversationKey}
              mode="chat"
              active={tab === "chat"}
              userId={user?.id}
              options={options}
              docId={docId}
              documentFormat={document.format}
              writable={writable}
              leaseToken={lease.token}
              onActivity={setChatActivity}
              onCommitted={() => void task.run(refreshDocument)}
              onFormatCitation={(item) => void formatResearchCitation(item)}
            />
          </TabsContent>
          <TabsContent
            value="drafting"
            keepMounted
            className="mt-0 flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
          >
            <ConversationPane
              key={conversationKey}
              mode="drafting"
              active={tab === "drafting"}
              userId={user?.id}
              options={options}
              docId={docId}
              documentFormat={document.format}
              writable={writable}
              leaseToken={lease.token}
              onActivity={setDraftingActivity}
              onAgentState={setDraftingAgent}
              onCommitted={() => void task.run(refreshDocument)}
              onFormatCitation={(item) => void formatResearchCitation(item)}
            />
          </TabsContent>
          <TabsContent
            value="review"
            className="mt-0 flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
          >
            <ReviewInspector
              snapshot={review.snapshot}
              findings={state.review_findings ?? []}
              unapplied={review.unapplied}
              decided={review.decided}
              canDecide={writable && canEdit}
              busy={review.busy || task.busy}
              error={review.error}
              unsent={review.unsent}
              canRetry={writable}
              retry={review.retry}
              locate={locate}
              decide={review.decide}
            />
          </TabsContent>
          <TabsContent
            value="citations"
            keepMounted
            className="mt-0 flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
          >
            {citationOpened && (
              <Suspense fallback={<QueryStatus pending error={null} />}>
                <CitationPanel
                  entries={citations}
                  add={addCitations}
                  remove={(id) =>
                    setCitations((previous) => previous.filter((item) => String(item.id) !== id))
                  }
                  insert={insertCitation}
                  writable={writable}
                  canInsert={canInsertCitation}
                />
              </Suspense>
            )}
          </TabsContent>
        </Tabs>
      </section>
    </>
  )
}

function ConversationPane({
  mode,
  active,
  userId,
  options,
  docId,
  documentFormat,
  writable,
  leaseToken,
  onActivity,
  onAgentState,
  onCommitted,
  onFormatCitation,
}: {
  mode: ConversationMode
  active: boolean
  userId?: string
  options: WorkspaceOptions
  docId: string
  documentFormat: DocumentFormat
  writable: boolean
  leaseToken?: string
  onActivity: (activity: ConversationActivity) => void
  onAgentState?: (agent: ConversationState | undefined) => void
  onCommitted: () => void
  onFormatCitation: (item: CitationItem) => void
}) {
  const workspaceId = options.headers["X-Workspace-ID"]
  const threadKey = `collab-workbench:${userId}:${workspaceId}:thread:${docId}:${mode}`
  const cache = useQueryClient()
  const threads = useDocumentThreads(options, docId, mode)
  const [rememberedThread, setRememberedThread] = useState(() => readSession(threadKey))
  const [composingNew, setComposingNew] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [pendingMessage, setPendingMessage] = useState<{
    threadId: string
    message: StreamMessage
  }>()
  const createThreadTask = useAction()
  const activeThread = composingNew
    ? undefined
    : (threads.data?.find((item) => item.id === rememberedThread) ?? threads.data?.[0])
  const threadId = activeThread?.id
  if (threadId && rememberedThread !== threadId) setRememberedThread(threadId)
  useEffect(() => {
    if (threadId) writeSession(threadKey, threadId)
  }, [threadKey, threadId])
  function selectThread(id: string) {
    writeSession(threadKey, id)
    setRememberedThread(id)
    setComposingNew(false)
    setHistoryOpen(false)
  }
  function startNewChat() {
    createThreadTask.reset()
    setComposingNew(true)
    setHistoryOpen(false)
  }
  async function startConversation(text: string) {
    let ok = false
    await createThreadTask.run(async () => {
      const { data } = await createThread({
        ...options,
        body: {
          title: deriveConversationTitle(text),
          document_id: docId,
          agent_mode: mode,
        },
      })
      cache.setQueryData<ThreadInfo[]>(
        documentThreadsKey(workspaceId, docId, mode),
        (items = []) => [data, ...items],
      )
      setPendingMessage({
        threadId: data.id,
        message: createHumanMessage(text),
      })
      selectThread(data.id)
      ok = true
    })
    return ok
  }
  const [agent, setAgent] = useState<ConversationState>()
  const [running, setRunning] = useState<{ threadId: string; sidecar: boolean }>()
  if (running && running.threadId !== threadId) setRunning(undefined)
  const busy = Boolean(threadId && running?.threadId === threadId)
  const sidecarBusy = busy && running?.sidecar === true
  const reportActivity = useEffectEvent(onActivity)
  const reportState = useEffectEvent((next: ConversationState | undefined) => onAgentState?.(next))

  useLayoutEffect(() => {
    reportActivity({ busy, sidecarBusy, creating: createThreadTask.busy })
  }, [busy, sidecarBusy, createThreadTask.busy])
  useEffect(() => {
    reportState(agent?.threadId === threadId ? agent : undefined)
  }, [agent, threadId])

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--line-subtle)] px-3 py-1.5">
        <span
          title={historyOpen ? "历史记录" : (activeThread?.title ?? "新对话")}
          className="min-w-0 truncate text-xs font-medium text-muted-foreground"
        >
          {historyOpen ? "历史记录" : (activeThread?.title ?? "新对话")}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {writable && (
            <Action
              size="sm"
              disabled={createThreadTask.busy || (!threadId && !historyOpen)}
              onClick={startNewChat}
            >
              <Icons.Plus />
              新对话
            </Action>
          )}
          <Action
            size="sm"
            aria-expanded={historyOpen}
            className={historyOpen ? "bg-[var(--bg-subtle)] text-foreground" : undefined}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <Icons.List />
            历史记录
          </Action>
        </div>
      </div>
      {historyOpen && (
        <ConversationHistory threads={threads} threadId={threadId} onSelect={selectThread} />
      )}
      <div hidden={historyOpen} className="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden">
        {threadId ? (
          <AgentInspector
            key={threadId}
            workspaceId={workspaceId}
            threadId={threadId}
            docId={docId}
            mode={mode}
            active={active && !historyOpen}
            documentFormat={documentFormat}
            writable={writable}
            leaseToken={leaseToken}
            initialMessage={pendingMessage?.threadId === threadId ? pendingMessage : undefined}
            onInitialMessageConsumed={() =>
              setPendingMessage((current) => (current?.threadId === threadId ? undefined : current))
            }
            onState={onAgentState ? (state) => setAgent({ threadId, state }) : undefined}
            onBusy={(busy, sidecar) => setRunning(busy ? { threadId, sidecar } : undefined)}
            onCommitted={onCommitted}
            onFormatCitation={onFormatCitation}
          />
        ) : !composingNew && (threads.isPending || threads.isError) ? (
          <div className="p-3">
            <QueryStatus
              pending={threads.isPending}
              error={threads.error}
              onRetry={() => void threads.refetch()}
            />
          </div>
        ) : (
          <EmptyChat
            mode={mode}
            documentFormat={documentFormat}
            writable={writable}
            leaseToken={leaseToken}
            busy={createThreadTask.busy}
            error={createThreadTask.error}
            onSend={startConversation}
          />
        )}
      </div>
    </>
  )
}
