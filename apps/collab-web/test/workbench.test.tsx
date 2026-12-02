// @vitest-environment jsdom
import { useEffect, type ComponentProps } from "react"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type {
  CollabAgentState,
  DocOp,
  DocumentInfo,
  ThreadInfo,
} from "@workspace/api-client/collab"
import { App } from "../src/App"
import {
  click,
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
  default: function EditorMock({ connect, readOnly }: ComponentProps<typeof OnlineDocx>) {
    useEffect(() => {
      connect(engine.editor as unknown as NonNullable<Parameters<typeof connect>[0]>)
      return () => connect(null)
    }, [connect])
    return <div aria-label="DOCX 编辑器" data-readonly={String(readOnly)} />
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

function workbench({
  viewer = false,
  state = {},
  latest = null,
  initial = user,
  handler,
}: {
  viewer?: boolean
  state?: CollabAgentState
  latest?: string | null
  initial?: typeof user
  handler?: Handler
} = {}) {
  let documents = [paper, template]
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
    "/workbench",
    (call) => {
      const override = handler?.(call)
      if (override !== undefined) return override
      const { path, method, body } = call
      if (path === "auth/me")
        return {
          ...user.user,
          workspaces: [{ ...space, ws_role: viewer ? "ws_viewer" : space.ws_role }],
        }
      if (path === "auth/refresh") return { ...user, access_token: "refreshed" }
      if (path === "documents" && method === "get") return documents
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
        return documents.find((item) => item.id === path.split("/")[1])
      if (path === "threads" && method === "post")
        return { ...thread, id: "new-thread", title: (body as { title: string }).title }
      if (path === "threads") return [thread]
      if (path.endsWith("/state")) return { active_doc_id: paper.id, ...state }
      if (path.startsWith("threads/")) return { ...thread, last_stream_id: latest }
      if (path === "memories/files/content") return { content_markdown: "# 记忆" }
      return []
    },
    initial,
  )
}

beforeEach(() => {
  sessionStorage.clear()
  engine.editor.getReviewItems.mockReturnValue([])
  vi.clearAllMocks()
  objectFetch.mockReset().mockImplementation(makeObjectResponse)
  vi.stubGlobal("fetch", objectFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("loads the document and template tree, filters it, creates from a template and completes a signed upload", async () => {
  const { calls } = workbench()
  await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
  expect(screen.getByRole("region", { name: "文稿编辑器" })).toBeTruthy()
  expect(screen.getByRole("region", { name: "检查器" })).toBeTruthy()
  expect(
    within(screen.getByRole("region", { name: "模板列表" })).getByText("报告模板"),
  ).toBeTruthy()
  fill("搜索文档和模板", "模板")
  expect(screen.queryByRole("button", { name: "毫米波报告" })).toBeNull()
  fill("搜索文档和模板", "")

  click("新建文档")
  fill("文档名称", "基于模板的报告")
  fill("起始模板", "template")
  click("创建文档")
  await screen.findByRole("heading", { name: "基于模板的报告" })
  expect(
    calls.find((call) => call.path === "documents" && call.method === "post")?.body,
  ).toMatchObject({ template_id: "template", title: "基于模板的报告" })

  click("上传 DOCX")
  const file = new File(["docx"], "本地报告.docx")
  fireEvent.change(screen.getByLabelText("DOCX 文件"), { target: { files: [file] } })
  click("确认上传")
  await screen.findByRole("heading", { name: "本地报告" })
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

  click("删除所选文档")
  await screen.findByRole("dialog", { name: "删除文档" })
  click("确认删除")
  await waitFor(() => expect(screen.queryByRole("button", { name: "本地报告" })).toBeNull())
  expect(
    calls.some(({ method, path }) => method === "delete" && path === "documents/uploaded"),
  ).toBe(true)
})

it("exports a document, acquires and releases a lease, and saves editor bytes", async () => {
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const { calls } = workbench()
  const editor = await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
  expect(editor.dataset.readonly).toBe("true")
  click("获取编辑锁")
  await screen.findByText(/编辑锁已获取.*chen/)
  expect(editor.dataset.readonly).toBe("false")
  click("保存文档")
  await screen.findByText("文档已保存")
  expect(engine.editor.save).toHaveBeenCalled()
  const put = objectFetch.mock.calls.find(([url]) => url === "/objects/upload")
  expect(put?.[1]?.body).toEqual(new ArrayBuffer(3))
  fill("导出格式", "markdown")
  click("导出")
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

it("opens and edits a workspace memory file and creates an associated thread", async () => {
  const { calls } = workbench()
  await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
  click("/outline.md")
  await screen.findByLabelText("记忆内容")
  fill("记忆内容", "# 更新")
  click("保存记忆")
  await waitFor(() => expect(calls.some(({ method }) => method === "put")).toBe(true))
  expect(calls.find(({ method }) => method === "put")?.body).toEqual({
    path: "/outline.md",
    content_markdown: "# 更新",
  })
  click("新建线程")
  fill("线程名称", "章节讨论")
  click("创建线程")
  await screen.findByRole("option", { name: "章节讨论" })
  expect(
    calls.find(({ method, path }) => path === "threads" && method === "post")?.body,
  ).toMatchObject({ document_id: "paper", title: "章节讨论" })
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
        quote: "实验证明",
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
  await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(true),
  )
  fill("助手模式", "planner")
  fill("对话输入", "规划报告")
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(false),
  )
  click("发送")
  await screen.findByRole("heading", { name: "确认大纲" })
  expect(document.querySelector(".katex-display")).toBeTruthy()
  expect(document.querySelectorAll(".katex")).toHaveLength(2)
  expect(screen.getByText("准备大纲")).toBeTruthy()
  expect(screen.getByText("进行中")).toBeTruthy()
  expect(screen.getByText(/知识库降级/)).toBeTruthy()
  expect(screen.getByText(/文献证据/)).toBeTruthy()
  await waitFor(() => expect(document.querySelector("pre.shiki")).toBeTruthy(), { timeout: 5000 })

  fill("大纲 Markdown", "# 更新大纲")
  fill("反馈意见", "增加实验段落")
  fill("后续推进模式", "drafting")
  click("确认并继续")
  await waitFor(() => expect(screen.queryByRole("heading", { name: "确认大纲" })).toBeNull())
  const wire = objectFetch.mock.calls.filter(([url]) => String(url).endsWith("/runs/stream"))
  expect(JSON.parse(String(wire[1][1]?.body))).toMatchObject({
    input: null,
    command: {
      resume: {
        approved: true,
        outline_markdown: "# 更新大纲",
        feedback: "增加实验段落",
        next_mode: "drafting",
      },
    },
  })
})

it.each(["采纳", "忽略"] as const)(
  "applies live operations only once and records %s with the revision ID",
  async (choice) => {
    const { calls } = workbench({
      state: {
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
    await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
    click("获取编辑锁")
    await waitFor(() => expect(engine.apply).toHaveBeenCalledTimes(1))
    expect(engine.apply).toHaveBeenCalledWith(
      engine.editor,
      [operation],
      expect.objectContaining({ track_changes: true }),
    )
    tab("审阅修订")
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

it("keeps viewers read-only in the editor, memory and review panes", async () => {
  const { calls } = workbench({
    viewer: true,
    state: {
      pending_doc_ops: [operation],
      review_findings: [
        { dimension: "fact", para_id: "10000001", severity: "high", reason: "需要证据" },
      ],
      interrupt: {
        kind: "outline_confirm",
        title: "确认",
        summary: "请审阅",
        outline_markdown: "# 初稿",
      },
    },
  })
  const editor = await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
  expect(editor.dataset.readonly).toBe("true")
  expect(screen.getAllByText(/只读访问/).length).toBeGreaterThan(0)
  await screen.findByRole("heading", { name: "确认大纲" })
  expect(screen.queryByLabelText("文稿提交方式")).toBeNull()
  for (const name of [
    "新建文档",
    "上传 DOCX",
    "删除所选文档",
    "新建线程",
    "获取编辑锁",
    "保存文档",
    "确认并继续",
    "发送",
  ])
    expect(screen.queryByRole("button", { name })).toBeNull()
  click("/glossary.md")
  const memory = await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")
  expect(memory.readOnly).toBe(true)
  expect(screen.queryByRole("button", { name: "保存记忆" })).toBeNull()
  click("关闭")
  tab("审阅修订")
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
  await screen.findByLabelText("DOCX 编辑器", undefined, { timeout: 6000 })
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
  await screen.findByRole("button", { name: "格式化引用" })
  click("格式化引用")
  const citations = await screen.findByRole("region", { name: "引文管理" })
  expect(within(citations).queryByRole("button", { name: /插入/ })).toBeNull()
  click("复制参考文献")
  await screen.findByText("已复制参考文献")
  expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^\[1\].*毫米波实验综述/))
  expect(engine.apply).not.toHaveBeenCalled()
})
