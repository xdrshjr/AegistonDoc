// @vitest-environment jsdom
import { useEffect, type ComponentProps } from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type {
  CollabAgentState,
  DocOp,
  DocumentInfo,
  StreamMessage,
  ThreadInfo,
} from "@workspace/api-client/collab"
import { App } from "../src/App"
import { documentThreadsKey } from "../src/components/thread-picker"
import {
  click,
  failure,
  fill,
  mount,
  session,
  tab,
  type Handler,
} from "../../../packages/ui/test/workbench-harness"
import type OnlineDocx from "../src/components/online-docx"

const engine = vi.hoisted(() => {
  const revision = {
    author: "AegistonDoc",
    kind: "insert",
    para_ids: ["10000001"],
    revision_ids: ["4"],
  }
  const editor = {
    on: vi.fn(() => () => {}),
    save: vi.fn(async () => new ArrayBuffer(3)),
    getReviewItems: vi.fn<() => unknown[]>(() => []),
    scrollToAnchor: vi.fn(() => true),
    highlightAnchor: vi.fn(),
  }
  const apply = vi.fn((_editor: unknown, ops: { op_id: string }[]) => {
    editor.getReviewItems.mockReturnValue([
      {
        key: "revision-insert-4",
        kind: "revision",
        revisionKind: "insert",
        author: "AegistonDoc",
        item: { addresses: [{ id: "4" }] },
      },
    ])
    return {
      applied_op_ids: ops.map(({ op_id }) => op_id),
      added_comments: [],
      reassigned_para_ids: {},
    }
  })
  const execute = vi.fn(({ operations }: { operations: { op: string }[] }) => {
    if (operations[0]?.op === "getRevisions")
      return {
        ok: true,
        revision: 1,
        results: [{ status: "ok", value: { kind: "handles", handles: ["handle"] } }],
      }
    editor.getReviewItems.mockReturnValue([])
    return { ok: true, results: [{ status: "ok" }] }
  })
  return { editor, revision, apply, execute }
})

vi.mock("../src/components/online-docx", () => ({
  default: function EditorMock({
    connect,
    readOnly,
    editingMode,
    onChange,
  }: ComponentProps<typeof OnlineDocx>) {
    useEffect(() => {
      connect(engine.editor as unknown as NonNullable<Parameters<typeof connect>[0]>)
      return () => connect(null)
    }, [connect])
    return (
      <div
        aria-label="DOCX 编辑器"
        data-readonly={String(readOnly)}
        data-editing-mode={editingMode}
        contentEditable={!readOnly}
        onInput={readOnly ? undefined : onChange}
      />
    )
  },
}))

vi.mock("@workspace/docx-agent-bridge", () => ({
  applyDocOps: engine.apply,
  adaptEditor: () => ({ execute: engine.execute, dispose: () => {} }),
  inspectDocument: () => ({
    paragraphs: [{ para_id: "10000001", text: "修订后的段落" }],
    revisions: engine.editor.getReviewItems().length ? [engine.revision] : [],
    comments: [],
    sections: [],
    equations: [],
    tables: [],
  }),
}))

vi.setConfig({ testTimeout: 12_000 })

const user = session("researcher")
const space = {
  id: "space",
  ws_type: "personal",
  ws_role: "ws_owner",
  name: "科研工作空间",
  owner_id: user.user.id,
}
const team = { ...space, id: "team", name: "合作工作空间", ws_type: "team" }
const now = "2026-11-28T00:00:00"
const paper: DocumentInfo = {
  id: "paper",
  title: "毫米波报告",
  doc_kind: "document",
  format: "docx",
  status: "active",
  storage_key: "documents/paper",
  workspace_id: space.id,
  version: 1,
  content_sha256: null,
  created_at: now,
  updated_at: now,
  size_bytes: 3,
  created_by_id: user.user.id,
  updated_by_id: user.user.id,
}
const template: DocumentInfo = { ...paper, id: "template", title: "报告模板", doc_kind: "template" }
const archived: DocumentInfo = { ...paper, id: "archived", title: "归档报告", status: "archived" }
const thread: ThreadInfo = {
  id: "thread",
  workspace_id: space.id,
  document_id: paper.id,
  status: "active",
  agent_mode: "chat",
  last_stream_id: null,
  title: "报告讨论",
  created_at: now,
  updated_at: now,
  created_by_id: user.user.id,
}
const draftingThread: ThreadInfo = {
  ...thread,
  id: "drafting-thread",
  agent_mode: "drafting",
  title: "报告改稿",
}
const threadKey = (mode: "chat" | "drafting") =>
  `collab-workbench:${user.user.id}:${space.id}:thread:${paper.id}:${mode}`
const operation: DocOp = {
  op: "insert_paragraph",
  op_id: "op1",
  para_id: "10000001",
  text: "补充结论",
  position: "after",
}

function sse(...frames: [string, string, unknown][]) {
  return new Response(
    frames
      .map(([id, event, data]) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      .join(""),
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  )
}

const objectFetch = vi.fn<(resource: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
const makeObjectResponse = () => Promise.resolve(new Response(new Uint8Array([1, 2, 3])))

function fillMessage(value: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "对话输入" }), { target: { value } })
}

function inputMessage(init?: RequestInit): StreamMessage {
  return JSON.parse(String(init?.body)).input.messages[0]
}

function workbench({
  path: initialPath = "/workbench",
  viewer = false,
  state = {},
  draftingState = {},
  latest = null,
  initial = user,
  handler,
}: {
  path?: string
  viewer?: boolean
  state?: CollabAgentState
  draftingState?: CollabAgentState
  latest?: string | null
  initial?: typeof user
  handler?: Handler
} = {}) {
  let documents = [paper, template, archived]
  let threads = [thread, draftingThread]
  let locked = false
  let version = 1
  const lease = {
    holder_username: "chen",
    holder_user_id: user.user.id,
    holder_type: "user",
    expires_at: new Date(Date.now() + 120_000).toISOString(),
    acquired_at: new Date().toISOString(),
  }
  return mount(
    <App />,
    "collab",
    initialPath,
    (call) => {
      const override = handler?.(call)
      if (override !== undefined) return override
      const { path, method, query, body, workspace } = call
      if (path === "auth/me")
        return {
          ...user.user,
          workspaces: [{ ...space, ws_role: viewer ? "ws_viewer" : space.ws_role }, team],
        }
      if (path === "auth/refresh") return { ...user, access_token: "refreshed" }
      if (path === "documents" && method === "get") return workspace === team.id ? [] : documents
      if (path === "documents" && method === "post") {
        const input = body as { title: string; defer_upload: boolean }
        const record = {
          ...paper,
          title: input.title,
          id: input.defer_upload ? "uploaded" : "created",
          storage_key: input.defer_upload ? null : "created.docx",
        }
        documents = [record, ...documents]
        return record
      }
      if (path.endsWith("/download-url")) return { url: "/objects/docx", method: "GET" }
      if (path.endsWith("/upload-url"))
        return {
          url: "/objects/upload",
          method: "PUT",
          upload_token: "signed",
          headers: { "Content-Type": "application/octet-stream" },
        }
      if (path.endsWith("/upload-complete")) {
        version++
        const id = path.split("/")[1]
        documents = documents.map((item) =>
          item.id === id ? { ...item, version, storage_key: "stored.docx" } : item,
        )
        return documents.find((item) => item.id === id)
      }
      if (path.endsWith("/export")) return { format: "markdown", text: "# 报告" }
      if (path.endsWith("/review-decisions")) return null
      if (path.endsWith("/lease")) {
        if (method === "post") {
          locked = true
          return { ...lease, lease_token: "lease-token" }
        }
        if (method === "delete") locked = false
        return { lease: locked ? lease : null }
      }
      if (path.startsWith("documents/") && method === "delete") {
        documents = documents.filter((item) => item.id !== path.split("/")[1])
        return null
      }
      if (path.startsWith("documents/"))
        return (
          documents.find((item) => item.id === path.split("/")[1]) ??
          failure(404, "DOCUMENT_NOT_FOUND")
        )
      if (path === "threads" && method === "post") {
        const { title, agent_mode } = body as Pick<ThreadInfo, "title" | "agent_mode">
        const base = agent_mode === "drafting" ? draftingThread : thread
        const added = { ...base, id: `new-${base.id}`, title }
        threads = [added, ...threads]
        return added
      }
      if (path === "threads")
        return threads.filter(
          (item) =>
            item.document_id === query.document_id &&
            item.agent_mode === query.agent_mode &&
            item.status === query.status,
        )
      if (path.startsWith("threads/")) {
        const found = threads.find((item) => item.id === path.split("/")[1])
        if (!found) return failure(404, "THREAD_NOT_FOUND")
        if (path.endsWith("/state"))
          return {
            active_doc_id: paper.id,
            ...(found.agent_mode === "drafting" ? draftingState : state),
          }
        return { ...found, last_stream_id: latest }
      }
      if (path === "memories/files/content") return { content_markdown: "# 记忆" }
      if (path === "memories/files" && method === "get") return [{ path: "/notes.md" }]
      return []
    },
    initial,
  )
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  engine.editor.getReviewItems.mockReturnValue([])
  vi.clearAllMocks()
  objectFetch.mockReset().mockImplementation(makeObjectResponse)
  vi.stubGlobal("fetch", objectFetch)
})

async function editorAt(doc: Pick<DocumentInfo, "id" | "title"> = paper) {
  await screen.findByRole("heading", { name: doc.title, level: 2 }, { timeout: 6000 })
  expect(screen.getByTestId("location").textContent).toBe(`/workbench/documents/${doc.id}`)
  return screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
}

async function openFromLibrary(doc = paper) {
  fireEvent.click(await screen.findByRole("button", { name: doc.title }, { timeout: 6000 }))
  return editorAt(doc)
}

async function chooseMenu(trigger: string, item: string | RegExp) {
  click(trigger)
  fireEvent.click(await screen.findByRole("menuitem", { name: item }))
}

async function makeDirty() {
  const editor = await openFromLibrary()
  click("获取编辑锁")
  await screen.findByText(/编辑锁已获取/)
  fireEvent.input(editor)
  await screen.findByText(/未保存/)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("opens a gallery document in the editor using the workspace list and returns to the library", async () => {
  const { calls } = workbench()
  await screen.findByRole("button", { name: paper.title }, { timeout: 6000 })
  expect(screen.queryByLabelText("DOCX 编辑器")).toBeNull()
  expect(calls.some(({ path }) => /download-url|lease|threads/.test(path))).toBe(false)
  await openFromLibrary()
  expect(screen.getByRole("region", { name: "文稿编辑器" })).toBeTruthy()
  expect(screen.getByRole("region", { name: "检查器" })).toBeTruthy()
  expect(screen.getByRole("link", { name: "文章编纂" }).getAttribute("aria-current")).toBe("page")
  expect(calls.some(({ path }) => path === "documents/paper")).toBe(false)
  const inspector = screen.getByRole("region", { name: "检查器" })
  click("折叠检查器")
  expect(inspector.classList.contains("collab-inspector-collapsed")).toBe(true)
  click("展开检查器")
  expect(inspector.classList.contains("collab-inspector-collapsed")).toBe(false)
  click("检查器")
  expect(inspector.classList.contains("collab-inspector-open")).toBe(true)
  fireEvent.keyDown(inspector, { key: "Escape" })
  expect(inspector.classList.contains("collab-inspector-open")).toBe(false)
  click("返回文档库")
  await screen.findByRole("button", { name: paper.title })
  expect(screen.getByTestId("location").textContent).toBe("/workbench")
  expect(screen.queryByLabelText("DOCX 编辑器")).toBeNull()
})

it("bounds the editor and inspector panels so each active panel can scroll independently", async () => {
  workbench({
    state: { messages: [{ type: "ai", id: "reply", content: "文稿讨论" }] },
    draftingState: { messages: [{ type: "ai", id: "draft-reply", content: "文稿修订" }] },
  })
  await openFromLibrary()

  const expectClasses = (element: Element | null | undefined, ...classes: string[]) =>
    expect(Array.from(element?.classList ?? [])).toEqual(expect.arrayContaining(classes))

  const editor = screen.getByRole("region", { name: "文稿编辑器" })
  const inspector = screen.getByRole("region", { name: "检查器" })
  const tablist = within(inspector).getByRole("tablist")
  const header = tablist.parentElement
  expect(
    within(tablist)
      .getAllByRole("tab")
      .map((button) => button.textContent),
  ).toEqual(["对话", "改稿", "审阅", "引文"])
  expectClasses(
    editor.parentElement,
    "grid",
    "h-full",
    "min-h-0",
    "grid-rows-[minmax(0,1fr)]",
    "overflow-hidden",
  )
  expectClasses(editor, "min-h-0", "overflow-hidden")
  expectClasses(inspector, "min-h-0", "overflow-hidden")
  expectClasses(header, "shrink-0")
  expectClasses(header?.parentElement, "flex", "flex-col", "min-h-0", "flex-1", "overflow-hidden")

  const chat = screen.getByRole("tabpanel", { name: "对话" })
  expect(await within(chat).findByText("文稿讨论")).toBeTruthy()
  const log = within(chat).getByRole("region", { name: "AI 助手" }).firstElementChild
  expectClasses(log, "min-h-0", "flex-1", "overflow-auto")
  expect(chat.hidden).toBe(false)
  expect(screen.getAllByRole("tabpanel")).toEqual([chat])
  expect(screen.getByRole("tab", { name: "对话" }).getAttribute("aria-controls")).toBe(chat.id)

  tab("改稿")
  const drafting = screen.getByRole("tabpanel", { name: "改稿" })
  expect(await within(drafting).findByText("文稿修订")).toBeTruthy()
  expect(chat.hidden).toBe(true)
  expect(drafting.hidden).toBe(false)
  expect(screen.getAllByRole("tabpanel")).toEqual([drafting])
  expect(screen.getByRole("tab", { name: "改稿" }).getAttribute("aria-controls")).toBe(drafting.id)
  const draftingLog = within(drafting).getByRole("region", { name: "AI 助手" }).firstElementChild
  expect(draftingLog).not.toBe(log)
  expectClasses(draftingLog, "min-h-0", "flex-1", "overflow-auto")
  await act(async () => {
    tab("引文")
    await import("../src/components/citation-panel")
  })
  const citations = screen.getByRole("tabpanel", { name: "引文" })
  const citationScroller = await within(citations).findByRole("region", { name: "引文管理" })
  expectClasses(citationScroller, "min-h-0", "flex-1", "overflow-auto")
  expect(chat.hidden).toBe(true)
  expect(drafting.hidden).toBe(true)
  expect(citations.hidden).toBe(false)
  expect(screen.getAllByRole("tabpanel")).toEqual([citations])

  tab("审阅")
  const review = screen.getByRole("tabpanel", { name: "审阅" })
  const reviewScroller = within(review).getByRole("region", { name: "审阅修订" })
  expectClasses(reviewScroller, "min-h-0", "flex-1", "overflow-auto")
  expect(screen.getAllByRole("tabpanel")).toEqual([review])
  expect(citations.hidden).toBe(true)
  expect(chat.hidden).toBe(true)
  expect(drafting.hidden).toBe(true)
  expect(review.hidden).toBe(false)

  expectClasses(chat, "flex", "flex-col", "min-h-0", "flex-1", "[&[hidden]]:hidden")
  expectClasses(drafting, "flex", "flex-col", "min-h-0", "flex-1", "[&[hidden]]:hidden")
  expectClasses(citations, "flex", "flex-col", "min-h-0", "flex-1", "[&[hidden]]:hidden")
  expectClasses(review, "flex", "flex-col", "min-h-0", "flex-1", "[&[hidden]]:hidden")

  tab("对话")
  expect(screen.getByRole("tabpanel", { name: "对话" })).toBe(chat)
  expect(within(chat).getByRole("region", { name: "AI 助手" }).firstElementChild).toBe(log)
  expect(drafting.isConnected && drafting.hidden).toBe(true)
  expect(citations.isConnected).toBe(true)
})

it("remembers each default thread when its history is refreshed in a different order", async () => {
  const { cache } = workbench()
  await openFromLibrary()
  await waitFor(() => {
    expect(sessionStorage.getItem(threadKey("chat"))).toBe(thread.id)
    expect(sessionStorage.getItem(threadKey("drafting"))).toBe(draftingThread.id)
  })
  await act(async () => {
    cache.setQueryData(documentThreadsKey(space.id, paper.id, "chat"), [
      { ...thread, id: "other-chat", title: "其他讨论" },
      thread,
    ])
    cache.setQueryData(documentThreadsKey(space.id, paper.id, "drafting"), [
      { ...draftingThread, id: "other-drafting", title: "其他改稿" },
      draftingThread,
    ])
  })
  for (const [tabName, other, current] of [
    ["对话", "其他讨论", thread.title],
    ["改稿", "其他改稿", draftingThread.title],
  ]) {
    tab(tabName)
    click("历史记录")
    const history = within(screen.getByRole("region", { name: "历史记录" }))
    expect(await history.findByRole("button", { name: new RegExp(other) })).toBeTruthy()
    expect(
      history.getByRole("button", { name: new RegExp(current) }).getAttribute("aria-current"),
    ).toBe("true")
  }
})

it("quickly switches to an active template and excludes archived documents", async () => {
  workbench()
  await openFromLibrary()
  const switcher = screen.getByRole("button", { name: "切换文档" })
  expect(switcher.textContent).toBe(paper.title)
  fireEvent.click(switcher)
  const item = await screen.findByRole("menuitem", { name: template.title })
  expect(screen.queryByRole("menuitem", { name: archived.title })).toBeNull()
  fireEvent.click(item)
  await editorAt(template)
  expect(screen.queryByRole("dialog", { name: "离开当前文档" })).toBeNull()
  expect(screen.getByRole("button", { name: "切换文档" }).textContent).toBe(template.title)
})

it("guards both editor navigation controls while a document has unsaved changes", async () => {
  const { calls } = workbench()
  await makeDirty()
  const beforeUnload = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(beforeUnload)
  expect(beforeUnload.defaultPrevented).toBe(true)

  click("返回文档库")
  await screen.findByRole("dialog", { name: "离开当前文档" })
  click("继续编辑")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByTestId("location").textContent).toBe("/workbench/documents/paper")
  expect(screen.getByText(/未保存/)).toBeTruthy()

  await chooseMenu("切换文档", template.title)
  await screen.findByRole("dialog", { name: "离开当前文档" })
  expect(screen.getByTestId("location").textContent).toBe("/workbench/documents/paper")
  click("确认离开")
  const editor = await editorAt(template)
  expect(editor.dataset.readonly).toBe("true")
  expect(screen.queryByText(/未保存/)).toBeNull()
  expect(
    calls.some(({ path, method }) => path === "documents/paper/lease" && method === "delete"),
  ).toBe(true)
  const afterLeaving = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(afterLeaving)
  expect(afterLeaving.defaultPrevented).toBe(false)
})

it("returns to the new workspace library when switching workspaces from the editor", async () => {
  const { calls, store } = workbench()
  await makeDirty()
  await chooseMenu("切换工作空间", /合作工作空间/)
  await screen.findByRole("heading", { name: team.name })
  expect(screen.getByTestId("location").textContent).toBe("/workbench")
  expect(store.getState().currentWorkspaceId).toBe(team.id)
  expect(screen.queryByRole("dialog", { name: "离开当前文档" })).toBeNull()
  await waitFor(() =>
    expect(calls.some(({ path, workspace }) => path === "documents" && workspace === team.id)).toBe(
      true,
    ),
  )
  expect(
    calls.some(
      ({ path, workspace }) => path.startsWith("documents/paper") && workspace === team.id,
    ),
  ).toBe(false)
})

it("resolves a direct link with a document absent from the workspace list", async () => {
  const { calls } = workbench({
    path: "/workbench/documents/paper",
    handler: ({ path }) => (path === "documents" ? [template] : undefined),
  })
  await editorAt()
  const requestedPaths = calls.map(({ path }) => path)
  expect(requestedPaths.indexOf("documents/paper")).toBeGreaterThan(
    requestedPaths.indexOf("documents"),
  )
  expect(calls.find(({ path }) => path === "documents/paper")?.workspace).toBe(space.id)
})

it.each(["detail", "list"] as const)(
  "returns to the library after a %s load failure",
  async (source) => {
    const { calls } = workbench({
      path: "/workbench/documents/missing",
      handler: ({ path }) => {
        if (source === "list" && path === "documents") failure(503, "DOCUMENTS_UNAVAILABLE")
      },
    })
    await screen.findByText(/无法打开文档/)
    expect(screen.queryByLabelText("DOCX 编辑器")).toBeNull()
    expect(calls.filter(({ path }) => path === "documents/missing")).toHaveLength(
      source === "detail" ? 1 : 0,
    )
    click("返回文档库")
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/workbench"))
  },
)

it("creates from a template and completes a signed upload before opening each editor", async () => {
  const { calls } = workbench()
  await screen.findByRole("button", { name: template.title })
  click("新建文档")
  fill("文档名称", "基于模板的报告")
  fill("起始模板", "template")
  click("创建文档")
  await editorAt({ id: "created", title: "基于模板的报告" })
  expect(
    calls.find((call) => call.path === "documents" && call.method === "post")?.body,
  ).toMatchObject({ template_id: "template", title: "基于模板的报告" })

  click("返回文档库")
  fireEvent.click(await screen.findByRole("button", { name: "上传 DOCX" }))
  const file = new File(["docx"], "本地报告.docx")
  fireEvent.change(screen.getByLabelText("DOCX 文件"), { target: { files: [file] } })
  click("确认上传")
  await editorAt({ id: "uploaded", title: "本地报告" })
  expect(objectFetch).toHaveBeenCalledWith("/objects/upload", {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  })
  expect(calls.find((call) => call.path === "documents/uploaded/upload-complete")?.body).toEqual({
    upload_token: "signed",
  })
  expect(
    calls
      .filter((call) => call.path.startsWith("documents/"))
      .every((call) => call.workspace === space.id),
  ).toBe(true)

  click("返回文档库")
  await screen.findByRole("button", { name: "本地报告" })
  await chooseMenu("更多操作：本地报告", "删除文档")
  await screen.findByRole("dialog", { name: "删除文档" })
  click("确认删除")
  await waitFor(() => expect(screen.queryByRole("button", { name: "本地报告" })).toBeNull())
  expect(
    calls.some(({ method, path }) => method === "delete" && path === "documents/uploaded"),
  ).toBe(true)
})

it("switches DOCX editing modes and resets to edit when the lease is released", async () => {
  workbench()
  const editor = await openFromLibrary()
  expect(screen.queryByRole("group", { name: "编辑模式" })).toBeNull()
  click("获取编辑锁")
  const modes = within(await screen.findByRole("group", { name: "编辑模式" }))
  const edit = modes.getByRole("button", { name: "编辑" })
  const suggest = modes.getByRole("button", { name: "建议" })
  expect(edit.getAttribute("aria-pressed")).toBe("true")
  expect(editor.dataset.editingMode).toBe("edit")
  fireEvent.click(suggest)
  expect(suggest.getAttribute("aria-pressed")).toBe("true")
  expect(edit.getAttribute("aria-pressed")).toBe("false")
  expect(editor.dataset.editingMode).toBe("suggesting")
  fireEvent.click(edit)
  expect(editor.dataset.editingMode).toBe("edit")
  fireEvent.click(suggest)
  click("释放编辑锁")
  await waitFor(() => expect(editor.dataset.readonly).toBe("true"))
  expect(screen.queryByRole("group", { name: "编辑模式" })).toBeNull()
  expect(editor.dataset.editingMode).toBe("edit")
})

it("saves with Ctrl+S inside the editor only while holding the lease", async () => {
  workbench()
  const editor = await openFromLibrary()
  const shortcut = { key: "s", ctrlKey: true }
  expect(fireEvent.keyDown(editor, shortcut)).toBe(false)
  expect(engine.editor.save).not.toHaveBeenCalled()
  click("获取编辑锁")
  await screen.findByText(/编辑锁已获取/)
  fireEvent.input(editor)
  expect(fireEvent.keyDown(editor, shortcut)).toBe(false)
  await screen.findByText("文档已保存")
  expect(engine.editor.save).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/未保存/)).toBeNull()
})

it("exports a document, acquires and releases a lease, and saves editor bytes", async () => {
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const { calls } = workbench()
  const editor = await openFromLibrary()
  expect(editor.dataset.readonly).toBe("true")
  click("获取编辑锁")
  await screen.findByText(/编辑锁已获取.*chen/)
  expect(editor.dataset.readonly).toBe("false")
  fireEvent.input(editor)
  await screen.findByText(/未保存/)
  click("保存文档")
  await screen.findByText("文档已保存")
  expect(screen.queryByText(/未保存/)).toBeNull()
  expect(engine.editor.save).toHaveBeenCalled()
  const put = objectFetch.mock.calls.find(([url]) => url === "/objects/upload")
  expect(put?.[1]?.body).toEqual(new ArrayBuffer(3))
  await chooseMenu("导出", "Markdown (.md)")
  await waitFor(() => expect(download).toHaveBeenCalled())
  expect(calls.find((call) => call.path.endsWith("/export"))?.body).toEqual({
    target_format: "markdown",
  })
  click("释放编辑锁")
  await waitFor(() => expect(editor.dataset.readonly).toBe("true"))
  expect(calls.filter((call) => call.path.endsWith("/lease")).map((call) => call.method)).toEqual(
    expect.arrayContaining(["get", "post", "delete"]),
  )
})

it("opens and edits a workspace memory file, starts a new chat, and switches via history", async () => {
  const replayPath = `/api/v1/threads/${thread.id}/stream`
  let completeReplay!: (response: Response) => void
  const replay = new Promise<Response>((resolve) => {
    completeReplay = resolve
  })
  let restoringHistory = false
  objectFetch.mockImplementation(async (url, init) => {
    if (String(url) === replayPath) return replay
    if (!String(url).endsWith("/runs/stream")) return makeObjectResponse()
    return sse(
      [
        "10-0",
        "values",
        {
          active_doc_id: paper.id,
          messages: [inputMessage(init), { type: "ai", id: "a1", content: "已收到章节讨论请求" }],
        },
      ],
      ["10-1", "end", null],
    )
  })
  const { calls } = workbench({
    handler: ({ path }) => {
      if (restoringHistory && path === `threads/${thread.id}`)
        return { ...thread, last_stream_id: "20-0" }
    },
  })
  await openFromLibrary()
  click("空间记忆")
  await screen.findByRole("menuitem", { name: "/notes.md" })
  expect(screen.getByRole("menuitem", { name: "/glossary.md" })).toBeTruthy()
  fireEvent.click(screen.getByRole("menuitem", { name: "/outline.md" }))
  expect((await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")).value).toBe("# 记忆")
  fill("记忆内容", "# 更新")
  click("保存记忆")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(calls.find(({ method }) => method === "put")?.body).toEqual({
    path: "/outline.md",
    content_markdown: "# 更新",
  })

  const inspector = within(screen.getByRole("region", { name: "检查器" }))
  expect(inspector.queryByLabelText("助手模式")).toBeNull()
  expect(inspector.queryByLabelText("文稿提交方式")).toBeNull()
  expect(inspector.queryByLabelText("切换对话线程")).toBeNull()
  expect(inspector.queryByRole("region", { name: "历史记录" })).toBeNull()

  fireEvent.click(inspector.getByRole("button", { name: "新对话" }))
  await screen.findByText("输入问题或写作需求，开始对话。")
  fillMessage("章节讨论")
  click("发送")
  await screen.findByText("已收到章节讨论请求")
  expect(
    calls.find(({ method, path }) => path === "threads" && method === "post")?.body,
  ).toMatchObject({ document_id: "paper", title: "章节讨论", agent_mode: "chat" })
  expect(sessionStorage.getItem(threadKey("chat"))).toBe("new-thread")
  expect(sessionStorage.getItem(threadKey("drafting"))).toBe(draftingThread.id)

  fireEvent.click(inspector.getByRole("button", { name: "历史记录" }))
  const history = within(await inspector.findByRole("region", { name: "历史记录" }))
  expect(history.getByRole("button", { name: /章节讨论/ }).getAttribute("aria-current")).toBe(
    "true",
  )
  const threadReads = () => calls.filter(({ path }) => path === `threads/${thread.id}/state`).length
  const previousThreadReads = threadReads()
  restoringHistory = true
  try {
    fireEvent.click(history.getByRole("button", { name: /报告讨论/ }))
    await waitFor(() => expect(inspector.queryByRole("region", { name: "历史记录" })).toBeNull())
    expect(sessionStorage.getItem(threadKey("chat"))).toBe(thread.id)
    await waitFor(() => expect(threadReads()).toBeGreaterThan(previousThreadReads))
    await waitFor(() => expect(objectFetch).toHaveBeenCalledWith(replayPath, expect.anything()))
    expect(inspector.getByText("正在接收对话…")).toBeTruthy()
    click("返回文档库")
    expect(screen.queryByRole("dialog", { name: "离开当前文档" })).toBeNull()
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/workbench"))
  } finally {
    restoringHistory = false
    completeReplay(sse(["20-0", "end", null]))
  }
  await openFromLibrary()
  fireEvent.click(
    within(screen.getByRole("region", { name: "检查器" })).getByRole("button", {
      name: "历史记录",
    }),
  )
  const reopenedHistory = within(await screen.findByRole("region", { name: "历史记录" }))
  expect(
    reopenedHistory.getByRole("button", { name: /报告讨论/ }).getAttribute("aria-current"),
  ).toBe("true")
  expect(sessionStorage.getItem(threadKey("chat"))).toBe(thread.id)
})

it("isolates chat and drafting sessions while a drafting reply applies revisions and keeps its messages visible", async () => {
  let completeChat!: (response: Response) => void
  let completeDrafting!: (response: Response) => void
  const chatResponse = new Promise<Response>((resolve) => {
    completeChat = resolve
  })
  const draftingResponse = new Promise<Response>((resolve) => {
    completeDrafting = resolve
  })
  const chatPath = "/api/v1/threads/" + thread.id + "/runs/stream"
  const draftingPath = "/api/v1/threads/" + draftingThread.id + "/runs/stream"
  const chatText = "标题可以怎么写？"
  const draftingText = "帮我把标题给成英文"
  const draftingReply = "已生成标题修订。"
  const replacement: DocOp = {
    op: "replace_paragraph",
    op_id: "title-edit",
    para_id: "10000001",
    text: "Millimeter-Wave Report",
  }
  objectFetch.mockImplementation(async (url) => {
    if (String(url) === chatPath) return chatResponse
    if (String(url) === draftingPath) return draftingResponse
    return makeObjectResponse()
  })
  const { calls } = workbench()
  const editor = await openFromLibrary()
  click("获取编辑锁")
  await waitFor(() => expect(editor.dataset.readonly).toBe("false"))

  const chat = screen.getByRole("tabpanel", { name: "对话" })
  click("历史记录")
  const chatHistory = within(await within(chat).findByRole("region", { name: "历史记录" }))
  expect(chatHistory.getByRole("button", { name: /报告讨论/ })).toBeTruthy()
  expect(chatHistory.queryByRole("button", { name: /报告改稿/ })).toBeNull()

  tab("改稿")
  const drafting = screen.getByRole("tabpanel", { name: "改稿" })
  expect(within(drafting).queryByRole("region", { name: "历史记录" })).toBeNull()
  click("历史记录")
  const draftingHistory = within(await within(drafting).findByRole("region", { name: "历史记录" }))
  expect(draftingHistory.getByRole("button", { name: /报告改稿/ })).toBeTruthy()
  expect(draftingHistory.queryByRole("button", { name: /报告讨论/ })).toBeNull()
  expect(
    calls
      .filter(({ path, method }) => path === "threads" && method === "get")
      .map(({ query }) => query),
  ).toEqual(
    expect.arrayContaining([
      { document_id: paper.id, agent_mode: "chat", status: "active" },
      { document_id: paper.id, agent_mode: "drafting", status: "active" },
    ]),
  )
  expect(sessionStorage.getItem(threadKey("chat"))).toBe(thread.id)
  expect(sessionStorage.getItem(threadKey("drafting"))).toBe(draftingThread.id)
  click("历史记录")

  tab("对话")
  expect(within(chat).getByRole("region", { name: "历史记录" })).toBeTruthy()
  click("历史记录")
  fillMessage(chatText)
  const chatSubmit = within(chat).getByRole<HTMLButtonElement>("button", { name: "发送" })
  await waitFor(() => expect(chatSubmit.disabled).toBe(false))
  fireEvent.click(chatSubmit)
  const requestFor = (path: string) =>
    objectFetch.mock.calls.find(([url]) => String(url) === path)?.[1]
  await waitFor(() => expect(requestFor(chatPath)).toBeDefined())
  const chatRequest = requestFor(chatPath)
  expect(JSON.parse(String(chatRequest?.body)).context.agent_mode).toBe("chat")
  expect(within(chat).getByText(chatText)).toBeTruthy()

  tab("改稿")
  expect(chatRequest?.signal?.aborted).toBe(false)
  expect(within(drafting).queryByText(chatText)).toBeNull()
  click("返回文档库")
  await screen.findByRole("dialog", { name: "离开当前文档" })
  click("继续编辑")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  fillMessage(draftingText)
  const submit = within(drafting).getByRole<HTMLButtonElement>("button", { name: "发送" })
  await waitFor(() => expect(submit.disabled).toBe(false))
  fireEvent.click(submit)
  expect(await within(drafting).findByText(draftingText)).toBeTruthy()
  await waitFor(() => expect(requestFor(draftingPath)).toBeDefined())
  const draftingRequest = requestFor(draftingPath)
  expect(JSON.parse(String(draftingRequest?.body))).toMatchObject({
    context: {
      agent_mode: "drafting",
      commit_mode: "live_preview",
      document_id: paper.id,
      lease_token: "lease-token",
    },
    input: { messages: [{ type: "human", content: draftingText }] },
  })
  const list = within(drafting).getByRole("list", { name: "对话消息" })
  const log = list.parentElement!
  Object.defineProperties(log, { clientHeight: { value: 300 }, scrollHeight: { value: 1300 } })
  vi.spyOn(list, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 100, 700 - log.scrollTop),
  )
  completeDrafting(
    sse(
      ["11-0", "messages/partial", [{ type: "ai", id: "provisional", content: "处理中" }]],
      ["11-1", "messages/complete", [{ type: "ai", id: "a2", content: draftingReply }]],
      [
        "11-2",
        "values",
        {
          active_doc_id: paper.id,
          messages: [{ type: "ai", id: "a2", content: draftingReply }],
          pending_doc_ops: [replacement],
          review_findings: [
            {
              dimension: "logic",
              para_id: "10000001",
              severity: "high",
              reason: "需要复核标题术语",
            },
          ],
          citations: [researchCitation, { ...researchCitation, chunk_id: "evidence-2", index: 8 }],
        },
      ],
      ["11-3", "end", null],
    ),
  )
  expect(await within(drafting).findByText(draftingReply)).toBeTruthy()
  expect(within(drafting).getAllByText(draftingText)).toHaveLength(1)
  expect(within(drafting).queryByText("处理中")).toBeNull()
  const summary = within(drafting).getByText("参考引文（2 条）")
  expect(summary.closest("details")?.open).toBe(false)
  expect(log.scrollTop).toBe(400)
  await waitFor(() => expect(engine.apply).toHaveBeenCalledTimes(1))
  expect(engine.apply).toHaveBeenCalledWith(
    engine.editor,
    [replacement],
    expect.objectContaining({ track_changes: true }),
  )

  tab("对话")
  log.scrollTop = 0
  fireEvent.scroll(log)
  expect(within(chat).queryByText(draftingText)).toBeNull()
  expect(within(chat).queryByText(draftingReply)).toBeNull()
  completeChat(
    sse(
      [
        "10-0",
        "values",
        {
          active_doc_id: paper.id,
          messages: [
            inputMessage(chatRequest),
            { type: "ai", id: "a1", content: "可以用英文标题。" },
          ],
        },
      ],
      ["10-1", "end", null],
    ),
  )
  expect(await within(chat).findByText("可以用英文标题。")).toBeTruthy()
  tab("审阅")
  expect(await screen.findByRole("article", { name: "新增修订" })).toBeTruthy()
  expect(screen.getByText("需要复核标题术语")).toBeTruthy()
  tab("改稿")
  expect(within(drafting).getByText(draftingText)).toBeTruthy()
  expect(within(drafting).getByText(draftingReply)).toBeTruthy()
  expect(log.scrollTop).toBe(400)
  fireEvent.click(summary)
  expect(summary.closest("details")?.open).toBe(true)
  const citations = within(drafting).getByRole("list", { name: "引文证据" })
  fireEvent.click(within(citations).getAllByRole("button", { name: "格式化引用" })[0])
  const citationPanel = await screen.findByRole("tabpanel", { name: "引文" })
  expect(
    await within(citationPanel).findByRole("button", {
      name: `移除 ${researchCitation.document_title}`,
    }),
  ).toBeTruthy()
})

it("starts a drafting thread without a lease and stages its revisions for review", async () => {
  objectFetch.mockImplementation(async (url, init) => {
    if (String(url) !== "/api/v1/threads/new-drafting-thread/runs/stream")
      return makeObjectResponse()
    return sse(
      [
        "10-0",
        "values",
        {
          active_doc_id: paper.id,
          messages: [inputMessage(init), { type: "ai", id: "reply", content: "已生成一条建议。" }],
          pending_doc_ops: [operation],
        },
      ],
      ["10-1", "end", null],
    )
  })
  const { calls } = workbench()
  await openFromLibrary()
  tab("改稿")
  const leaseHint = "获取编辑锁后，修订会自动写入文档。当前生成的修订会暂存于「审阅」。"
  expect(await screen.findByText(leaseHint)).toBeTruthy()
  click("新对话")
  expect(screen.getByText("输入改稿要求，AI 会生成文档修订。")).toBeTruthy()
  expect(screen.getByText(leaseHint)).toBeTruthy()
  fillMessage("补充结论")
  click("发送")
  await screen.findByText("已生成一条建议。")
  expect(sessionStorage.getItem(threadKey("drafting"))).toBe("new-drafting-thread")
  expect(sessionStorage.getItem(threadKey("chat"))).toBe(thread.id)
  expect(calls.find(({ path, method }) => path === "threads" && method === "post")?.body).toEqual({
    document_id: paper.id,
    title: "补充结论",
    agent_mode: "drafting",
  })
  const request = objectFetch.mock.calls.find(([url]) => String(url).endsWith("/runs/stream"))
  const body = JSON.parse(String(request?.[1]?.body))
  expect(body.context).toEqual({
    agent_mode: "drafting",
    commit_mode: "live_preview",
    document_id: paper.id,
  })

  tab("审阅")
  const suggestion = await screen.findByRole("article", { name: "待应用建议" })
  expect(within(suggestion).getByText("补充结论")).toBeTruthy()
  expect(engine.apply).not.toHaveBeenCalled()
  click("获取编辑锁")
  await waitFor(() => expect(engine.apply).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole("article", { name: "待应用建议" })).toBeNull()
  tab("改稿")
  expect(screen.queryByText(leaseHint)).toBeNull()
  tab("审阅")
  expect(await screen.findByRole("article", { name: "新增修订" })).toBeTruthy()
})

it("blocks drafting in non-DOCX documents and keeps chat available", async () => {
  workbench({
    handler: ({ path }) => {
      if (path === "documents") return [{ ...paper, format: "markdown" }]
    },
  })
  fireEvent.click(await screen.findByRole("button", { name: paper.title }))
  await screen.findByText(/在线编辑需要 DOCX 文档/)
  tab("改稿")
  expect(await screen.findByText("改稿仅支持 DOCX 文档。")).toBeTruthy()
  expect(screen.getByPlaceholderText<HTMLTextAreaElement>("输入改稿要求").disabled).toBe(true)
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(true)
  tab("对话")
  expect(screen.getByPlaceholderText<HTMLTextAreaElement>("输入问题或写作需求").disabled).toBe(
    false,
  )
})

it("replays an accepted prompt when its live stream cursor expires", async () => {
  let posts = 0
  objectFetch.mockImplementation(async (url) => {
    if (String(url).endsWith("/runs/stream")) {
      posts++
      return sse(["10-0", "metadata", {}], ["", "error", { error: "StreamCursorExpired" }])
    }
    if (String(url).endsWith("/stream"))
      return sse(
        ["10-1", "values", { messages: [{ type: "ai", id: "reply", content: "续传完成" }] }],
        ["10-2", "end", null],
      )
    return makeObjectResponse()
  })
  workbench({ path: `/workbench/documents/${paper.id}` })
  await screen.findByRole("textbox", { name: "对话输入" }, { timeout: 8000 })
  fillMessage("继续改稿")
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送" })
  await waitFor(() => expect(send.disabled).toBe(false))
  fireEvent.click(send)
  await screen.findByText("续传完成")
  expect(screen.getByText("继续改稿")).toBeTruthy()
  expect(screen.queryByDisplayValue("继续改稿")).toBeNull()
  expect(posts).toBe(1)
})

it("restores a rejected prompt as a draft and keeps it out of subsequent turns", async () => {
  let runs = 0
  objectFetch.mockImplementation(async (url) => {
    if (!String(url).endsWith("/runs/stream")) return makeObjectResponse()
    if (++runs === 1) return Response.json({ code: "THREAD_BUSY" }, { status: 409 })
    const messages = [{ type: "ai", id: "reply", content: "已修订标题" }]
    return sse(["10-0", "values", { messages }], ["10-1", "end", null])
  })
  workbench({ path: `/workbench/documents/${paper.id}` })
  await screen.findByRole("textbox", { name: "对话输入" }, { timeout: 8000 })
  fillMessage("未受理的改稿要求")
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送" })
  await waitFor(() => expect(send.disabled).toBe(false))
  fireEvent.click(send)
  await screen.findByText(/THREAD_BUSY/)
  expect(screen.getByDisplayValue("未受理的改稿要求")).toBeTruthy()
  fillMessage("修订标题")
  fireEvent.click(send)
  await screen.findByText("已修订标题")
  const log = screen.getByRole("list", { name: "对话消息" })
  expect(within(log).queryByText("未受理的改稿要求")).toBeNull()
  expect(within(log).getByText("修订标题")).toBeTruthy()
})

it("streams KaTeX, Shiki, todos and citations, then resumes with an edited outline", async () => {
  const promptResult: CollabAgentState = {
    active_doc_id: paper.id,
    messages: [
      {
        type: "ai",
        id: "reply",
        content: "行内 $x^2$\n$$a+b$$\n\x60\x60\x60js\nconst x = 1\n\x60\x60\x60",
      },
    ],
    todos: [{ id: "task", title: "准备大纲", status: "in_progress" }],
    citations: [
      {
        document_id: "ref",
        chunk_id: "chunk",
        index: 1,
        document_title: "文献证据",
        page_no: 4,
        quote: "**实验证明**",
        latex_content: "b^2",
      },
    ],
    kb_degraded_reason: "超时",
    interrupt: {
      kind: "outline_confirm",
      title: "确认",
      summary: "请审阅",
      outline_markdown: "# 初稿",
    },
  }
  let runs = 0
  objectFetch.mockImplementation(async (url) => {
    if (!String(url).endsWith("/runs/stream")) return makeObjectResponse()
    if (++runs === 1) return sse(["10-0", "values", promptResult], ["10-1", "end", null])
    return sse(
      ["11-0", "values", { ...promptResult, interrupt: null, outline_confirmed: true }],
      ["11-1", "end", null],
    )
  })
  workbench()
  await openFromLibrary()
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(true),
  )
  fillMessage("规划报告")
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(false),
  )
  click("发送")
  await screen.findByRole("heading", { name: "确认大纲" })
  expect(screen.getByRole("heading", { name: "初稿" })).toBeTruthy()
  expect(document.querySelector(".katex-display")).toBeTruthy()
  const summary = screen.getByText("参考引文（1 条）")
  const details = summary.closest("details")!
  expect(details.open).toBe(false)
  fireEvent.click(summary)
  expect(details.open).toBe(true)
  expect(document.querySelectorAll(".katex")).toHaveLength(3)
  expect(screen.getByText("准备大纲")).toBeTruthy()
  expect(screen.getByText("进行中")).toBeTruthy()
  expect(screen.getByText(/知识库降级/)).toBeTruthy()
  expect(screen.getByText(/文献证据/)).toBeTruthy()
  const citations = screen.getByRole("list", { name: "引文证据" })
  expect(within(citations).getByText("实验证明").tagName).toBe("STRONG")
  expect(citations.querySelector(".katex-display annotation")?.textContent).toBe("b^2")
  await waitFor(() => expect(document.querySelector("pre.shiki")).toBeTruthy(), { timeout: 5000 })

  fill("大纲 Markdown", "# 更新大纲")
  fill("反馈意见", "增加实验段落")
  const resume = screen.getByRole<HTMLButtonElement>("button", { name: "确认并继续" })
  await waitFor(() => expect(resume.disabled).toBe(false))
  fireEvent.click(resume)
  await waitFor(() => expect(screen.queryByRole("heading", { name: "确认大纲" })).toBeNull())
  const wire = objectFetch.mock.calls.filter(([url]) => String(url).endsWith("/runs/stream"))
  expect(JSON.parse(String(wire[1][1]?.body))).toMatchObject({
    input: null,
    command: {
      resume: {
        approved: true,
        outline_markdown: "# 更新大纲",
        feedback: "增加实验段落",
        next_mode: null,
      },
    },
  })
})

it.each(["采纳", "忽略"] as const)(
  "applies live operations only once and records %s with the revision ID",
  async (choice) => {
    const { calls } = workbench({
      draftingState: {
        pending_doc_ops: [operation, operation],
        review_findings: [
          {
            dimension: "logic",
            para_id: "10000001",
            severity: "high",
            reason: "缺乏衔接",
            suggestion: "补齐推导",
          },
        ],
      },
    })
    await openFromLibrary()
    click("获取编辑锁")
    await waitFor(() => expect(engine.apply).toHaveBeenCalledTimes(1))
    expect(engine.apply).toHaveBeenCalledWith(
      engine.editor,
      [operation],
      expect.objectContaining({ track_changes: true }),
    )
    tab("审阅")
    const card = await screen.findByRole("article", { name: "新增修订" })
    expect(screen.getByText("缺乏衔接")).toBeTruthy()
    fireEvent.click(within(card).getByRole("button", { name: "定位段落" }))
    expect(engine.editor.scrollToAnchor).toHaveBeenCalledWith({ paraId: "10000001" })
    fireEvent.change(within(card).getByLabelText("偏好备注（可选）"), {
      target: { value: "保留术语" },
    })
    fireEvent.click(within(card).getByRole("button", { name: choice }))
    await screen.findByText(choice === "采纳" ? "已采纳并记录" : "已忽略并记录")
    const decision = choice === "采纳" ? "accept" : "reject"
    expect(engine.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [
          { op: choice === "采纳" ? "acceptRevision" : "rejectRevision", revision: "handle" },
        ],
      }),
    )
    expect(
      calls.find(({ path }) => path === "documents/paper/review-decisions")?.body,
    ).toMatchObject({
      decision,
      revision_id: "4",
      preference_note: "保留术语",
    })
  },
)

it("keeps viewers read-only in the gallery, editor, memory and review panes", async () => {
  const { calls } = workbench({
    viewer: true,
    state: {
      interrupt: {
        kind: "outline_confirm",
        title: "确认",
        summary: "请审阅",
        outline_markdown: "# 初稿",
      },
    },
    draftingState: {
      pending_doc_ops: [operation],
      review_findings: [
        { dimension: "fact", para_id: "10000001", severity: "high", reason: "需要证据" },
      ],
    },
  })
  await screen.findByRole("button", { name: paper.title })
  expect(screen.getByText("只读访问")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "新建文档" })).toBeNull()
  expect(screen.queryByRole("button", { name: "上传 DOCX" })).toBeNull()
  click(`更多操作：${template.title}`)
  await screen.findByRole("menuitem", { name: "打开文档" })
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["打开文档"])
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  const editor = await openFromLibrary()
  expect(editor.dataset.readonly).toBe("true")
  expect(screen.getAllByText(/只读访问/).length).toBeGreaterThan(0)
  await screen.findByRole("heading", { name: "确认大纲" })
  expect(screen.queryByLabelText("助手模式")).toBeNull()
  expect(screen.queryByLabelText("文稿提交方式")).toBeNull()
  for (const name of ["新对话", "获取编辑锁", "保存文档", "确认并继续", "发送"])
    expect(screen.queryByRole("button", { name })).toBeNull()
  expect(screen.getByRole("button", { name: "历史记录" })).toBeTruthy()
  await chooseMenu("空间记忆", "/glossary.md")
  const memory = await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")
  expect(memory.readOnly).toBe(true)
  expect(screen.queryByRole("button", { name: "保存记忆" })).toBeNull()
  click("关闭")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  tab("审阅")
  await screen.findByText("需要证据")
  expect(screen.queryByRole("button", { name: "采纳" })).toBeNull()
  expect(screen.queryByRole("button", { name: "忽略" })).toBeNull()
  expect(engine.apply).not.toHaveBeenCalled()
  expect(calls.every(({ method }) => method === "get")).toBe(true)
})

const researchCitation = {
  document_id: "survey-paper",
  document_title: "毫米波实验综述",
  chunk_id: "evidence",
  index: 7,
  page_no: 12,
  quote: "实验条件和测量结果",
}

it("formats research evidence and inserts numbered references as tracked DOCX changes", async () => {
  workbench({ state: { citations: [researchCitation] } })
  await openFromLibrary()
  await screen.findByRole("button", { name: "格式化引用" })
  click("格式化引用")
  const citations = await screen.findByRole("region", { name: "引文管理" })
  expect(within(citations).getByText(/^\[1\].*毫米波实验综述/)).toBeTruthy()
  expect(
    within(citations).getByRole<HTMLButtonElement>("button", { name: "插入 [1]" }).disabled,
  ).toBe(true)
  fill("引文样式", "ieee")
  click("获取编辑锁")
  await screen.findByText(/编辑锁已获取/)
  click("插入 [1]")
  await screen.findByText("已插入文中编号修订")
  expect(engine.apply).toHaveBeenCalledWith(
    engine.editor,
    [
      expect.objectContaining({
        op: "insert_paragraph",
        para_id: "10000001",
        text: "[1]",
        position: "after",
      }),
    ],
    expect.objectContaining({ track_changes: true }),
  )
  click("插入参考文献")
  await screen.findByText("已插入参考文献修订")
  expect(engine.apply).toHaveBeenLastCalledWith(
    engine.editor,
    [expect.objectContaining({ text: expect.stringMatching(/^\[1\].*毫米波实验综述/) })],
    expect.objectContaining({ track_changes: true }),
  )
})

it("lets viewers format and copy citations without offering document writes", async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }))
  workbench({ viewer: true, state: { citations: [researchCitation] } })
  await openFromLibrary()
  await screen.findByRole("button", { name: "格式化引用" })
  click("格式化引用")
  const citations = await screen.findByRole("region", { name: "引文管理" })
  expect(within(citations).queryByRole("button", { name: /插入/ })).toBeNull()
  click("复制参考文献")
  await screen.findByText("已复制参考文献")
  expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^\[1\].*毫米波实验综述/))
  expect(engine.apply).not.toHaveBeenCalled()
})
