// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useParams } from "react-router"
import type { DocumentInfo, MemoryFile } from "@workspace/api-client/collab"
import { Icons } from "@workspace/ui/components/icons"
import { WorkbenchApp } from "@workspace/ui/workbench"
import { App } from "../src/App"
import { documentListKey } from "../src/lib/collab-api"
import WorkbenchPage from "../src/pages/workbench-page"
import {
  click,
  failure,
  fill,
  mount,
  session,
  tab,
  type Handler,
} from "../../../packages/ui/test/workbench-harness"

const user = session("researcher")
const space = {
  id: "space",
  name: "科研工作空间",
  ws_type: "personal",
  ws_role: "ws_owner",
  owner_id: user.user.id,
} as const
const primary: DocumentInfo = {
  id: "paper",
  title: "Beta 报告",
  doc_kind: "document",
  format: "docx",
  status: "active",
  storage_key: "documents/paper",
  workspace_id: space.id,
  version: 2,
  size_bytes: 12 * 1024,
  content_sha256: null,
  created_at: "2026-11-24T00:00:00Z",
  updated_at: "2026-11-29T00:00:00Z",
  created_by_id: user.user.id,
  updated_by_id: user.user.id,
}
const draft: DocumentInfo = {
  ...primary,
  id: "draft",
  title: "Alpha 草稿",
  status: "draft",
  storage_key: null,
  size_bytes: 0,
  created_at: "2026-11-26T00:00:00Z",
  updated_at: "2026-11-27T00:00:00Z",
}
const note: DocumentInfo = {
  ...primary,
  id: "note",
  title: "Gamma 实验记录",
  format: "markdown",
  created_at: "2026-11-28T00:00:00Z",
  updated_at: "2026-11-28T00:00:00Z",
}
const template: DocumentInfo = {
  ...primary,
  id: "template",
  title: "报告模板",
  doc_kind: "template",
}
const archived: DocumentInfo = { ...primary, id: "archived", title: "归档报告", status: "archived" }
const viewModeKey = "collab-workbench:view-mode"

function EditorDestination() {
  const { docId } = useParams()
  return <p>文档详情 {docId}</p>
}

function GalleryWithDestination() {
  return (
    <WorkbenchApp
      domain="collab"
      extraRoutes={[
        {
          path: "/workbench",
          label: "文章编纂",
          icon: Icons.Doc,
          element: <WorkbenchPage />,
        },
        {
          path: "/workbench/documents/:docId",
          label: "文档详情",
          icon: Icons.Doc,
          hidden: true,
          element: <EditorDestination />,
        },
      ]}
    />
  )
}

const objectFetch = vi.fn<typeof fetch>()

function gallery({
  viewer = false,
  realApp = false,
  initialDocuments = [primary, draft, note, template, archived],
  handler,
}: {
  viewer?: boolean
  realApp?: boolean
  initialDocuments?: DocumentInfo[]
  handler?: Handler
} = {}) {
  let documents = [...initialDocuments]
  const currentUser = {
    ...user.user,
    workspaces: [{ ...space, ws_role: viewer ? ("ws_viewer" as const) : space.ws_role }],
  }
  const memories: MemoryFile[] = [
    {
      path: "/outline.md",
      scope: "workspace_outline",
      content_markdown: "# 大纲",
      updated_at: primary.updated_at,
    },
    {
      path: "/notes.md",
      scope: "workspace_note",
      content_markdown: "# 笔记",
      updated_at: primary.updated_at,
    },
  ]
  return mount(
    realApp ? <App /> : <GalleryWithDestination />,
    "collab",
    "/workbench",
    (call) => {
      const override = handler?.(call)
      if (override !== undefined) return override
      const { path, method, body } = call
      if (path === "auth/me") return currentUser
      if (path === "documents" && method === "get") return documents
      if (path === "documents" && method === "post") {
        const input = body as {
          title: string
          doc_kind: DocumentInfo["doc_kind"]
          defer_upload: boolean
          template_id?: string
        }
        const record: DocumentInfo = {
          ...primary,
          title: input.title,
          doc_kind: input.doc_kind,
          id: input.defer_upload ? "uploaded" : input.template_id ? "from-template" : "created",
          storage_key: input.defer_upload ? null : "created.docx",
        }
        documents = [record, ...documents]
        return record
      }
      if (path === "documents/uploaded/upload-url")
        return {
          url: "/objects/upload",
          method: "PUT",
          upload_token: "signed",
          headers: { "Content-Type": "application/octet-stream" },
        }
      if (path === "documents/uploaded/upload-complete") {
        documents = documents.map((doc) =>
          doc.id === "uploaded" ? { ...doc, storage_key: "uploaded.docx", version: 3 } : doc,
        )
        return documents.find((doc) => doc.id === "uploaded")
      }
      if (path.startsWith("documents/")) {
        const id = path.split("/")[1]
        if (method === "patch") {
          const update = body as Partial<Pick<DocumentInfo, "title" | "status">>
          documents = documents.map((doc) => (doc.id === id ? { ...doc, ...update } : doc))
          return documents.find((doc) => doc.id === id)
        }
        if (method === "delete") {
          documents = documents.filter((doc) => doc.id !== id)
          return null
        }
      }
      if (path === "memories/files" && method === "get") return memories
      if (path === "memories/files/content" && method === "get") return memories[0]
      if (path === "memories/files" && method === "put") {
        const input = body as Pick<MemoryFile, "path" | "content_markdown">
        memories[0] = { ...memories[0], ...input }
        return memories[0]
      }
      return failure(500, `UNEXPECTED_REQUEST_${method}_${path}`)
    },
    { ...user, user: currentUser },
  )
}

function region(name: string) {
  return within(screen.getByRole("region", { name }))
}

function card(title: string) {
  return screen.findByRole("button", { name: title })
}

async function menu(title: string, choice: string) {
  click(`更多操作：${title}`)
  fireEvent.click(await screen.findByRole("menuitem", { name: choice }))
}

async function destination(id: string) {
  await screen.findByText(`文档详情 ${id}`)
  expect(screen.getByTestId("location").textContent).toBe(`/workbench/documents/${id}`)
}

beforeEach(() => {
  localStorage.clear()
  objectFetch.mockReset().mockResolvedValue(new Response(null, { status: 200 }))
  vi.stubGlobal("fetch", objectFetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it("renders document and template covers at the real workbench entry without loading an editor", async () => {
  const { calls } = gallery({ realApp: true })
  await card(primary.title)
  expect(screen.getByRole("heading", { name: space.name })).toBeTruthy()
  expect(screen.getByText("3 篇文档 · 1 个模板")).toBeTruthy()
  const article = region("文档列表").getByRole("button", { name: primary.title }).closest("article")
  const operations = within(article!).getByRole("button", { name: `更多操作：${primary.title}` })
  expect(operations.parentElement).toBe(article)
  expect(article?.querySelector("button button")).toBeNull()
  const templateCard = region("模板列表").getByRole("article")
  expect(templateCard.querySelector('[data-template="true"]')).toBeTruthy()
  expect(
    region("文档列表")
      .getByRole("button", { name: draft.title })
      .closest("article")
      ?.querySelector('[data-blank="true"]'),
  ).toBeTruthy()
  expect(screen.queryByRole("button", { name: archived.title })).toBeNull()
  expect(region("空间记忆").getByRole("button", { name: "/outline.md" })).toBeTruthy()
  expect(region("空间记忆").getByRole("button", { name: "/glossary.md" })).toBeTruthy()
  await region("空间记忆").findByRole("button", { name: "/notes.md" })
  expect(calls.some(({ path }) => /download-url|lease|threads/.test(path))).toBe(false)
  expect(objectFetch).not.toHaveBeenCalled()
  expect(screen.queryByRole("region", { name: "文稿编辑器" })).toBeNull()
})

it("opens a card at its document URL", async () => {
  gallery()
  fireEvent.click(await card(primary.title))
  await destination(primary.id)
})

it("switches all four scopes and clears title filters", async () => {
  gallery()
  await card(primary.title)
  expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true")
  tab("文档")
  expect(screen.queryByRole("region", { name: "模板列表" })).toBeNull()
  expect(screen.queryByRole("region", { name: "空间记忆" })).toBeNull()
  fill("搜索文档和模板", "beta")
  expect(region("文档列表").getByRole("button", { name: primary.title })).toBeTruthy()
  expect(screen.queryByRole("button", { name: draft.title })).toBeNull()
  fill("搜索文档和模板", "不存在")
  expect(screen.getByText("没有匹配的文档或模板")).toBeTruthy()
  click("清除筛选")
  expect(screen.getByLabelText<HTMLInputElement>("搜索文档和模板").value).toBe("")
  expect(region("文档列表").getByRole("button", { name: draft.title })).toBeTruthy()
  fill("搜索文档和模板", "Alpha")
  click("清空搜索")
  expect(region("文档列表").getByRole("button", { name: primary.title })).toBeTruthy()
  tab("模板")
  expect(region("模板列表").getByRole("button", { name: template.title })).toBeTruthy()
  expect(screen.queryByRole("region", { name: "文档列表" })).toBeNull()
  tab("已归档")
  expect(region("已归档列表").getByRole("button", { name: archived.title })).toBeTruthy()
  expect(screen.queryByRole("region", { name: "模板列表" })).toBeNull()
  tab("全部")
  expect(screen.getByRole("region", { name: "空间记忆" })).toBeTruthy()
  expect(screen.queryByRole("button", { name: archived.title })).toBeNull()
})

it("shows creation and upload shortcuts for an empty library", async () => {
  gallery({ initialDocuments: [] })
  expect(await screen.findByText("暂无文档")).toBeTruthy()
  const documents = region("文档列表")
  expect(documents.getByRole("button", { name: "上传 DOCX" })).toBeTruthy()
  fireEvent.click(documents.getByRole("button", { name: "新建文档" }))
  expect(await screen.findByRole("dialog", { name: "新建文档" })).toBeTruthy()
})

it("sorts by updated time, creation time and title", async () => {
  gallery()
  await card(primary.title)
  const orderedTitles = () =>
    region("文档列表")
      .getAllByRole("article")
      .map((element) => within(element).getAllByRole("button")[1].textContent)
  expect(orderedTitles()).toEqual([primary.title, note.title, draft.title])
  fill("排序方式", "created_desc")
  expect(orderedTitles()).toEqual([note.title, draft.title, primary.title])
  fill("排序方式", "title_asc")
  expect(orderedTitles()).toEqual([draft.title, primary.title, note.title])
})

it("opens the list view, persists the preference and lets a row open its document", async () => {
  gallery()
  await card(primary.title)
  const view = (name: string) => screen.getByRole("button", { name })
  expect(view("网格视图").getAttribute("aria-pressed")).toBe("true")
  click("列表视图")
  expect(view("列表视图").getAttribute("aria-pressed")).toBe("true")
  const table = within(region("文档列表").getByRole("table"))
  expect(table.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
    "名称",
    "类型",
    "格式",
    "状态",
    "版本",
    "大小",
    "更新时间",
    "操作",
  ])
  expect(localStorage.getItem(viewModeKey)).toBe("list")
  cleanup()

  gallery()
  await card(primary.title)
  expect(view("列表视图").getAttribute("aria-pressed")).toBe("true")
  expect(region("文档列表").getByRole("table")).toBeTruthy()
  click("网格视图")
  expect(region("文档列表").getAllByRole("article")).toHaveLength(3)
  expect(localStorage.getItem(viewModeKey)).toBe("grid")
  click("列表视图")
  fireEvent.click(region("文档列表").getByRole("button", { name: primary.title }))
  await destination(primary.id)
})

it.each([
  { fromTemplate: false, id: "created" },
  { fromTemplate: true, id: "from-template" },
])("creates a document and navigates to $id", async ({ fromTemplate, id }) => {
  const { calls, cache } = gallery()
  await card(template.title)
  if (fromTemplate) {
    await menu(template.title, "基于此模板新建")
    expect(screen.getByLabelText<HTMLSelectElement>("起始模板").value).toBe(template.id)
    expect(screen.getByLabelText<HTMLSelectElement>("文档类型").value).toBe("document")
  } else {
    click("新建文档")
  }
  expect(screen.getByTestId("location").textContent).toBe("/workbench")
  fill("文档名称", "研究计划")
  click("创建文档")
  await destination(id)
  expect(calls.find(({ path, method }) => path === "documents" && method === "post")).toMatchObject(
    {
      workspace: space.id,
      body: {
        title: "研究计划",
        doc_kind: "document",
        defer_upload: false,
        ...(fromTemplate ? { template_id: template.id } : {}),
      },
    },
  )
  expect(cache.getQueryData(documentListKey(space.id))).toEqual(
    expect.arrayContaining([expect.objectContaining({ id, title: "研究计划" })]),
  )
})

it("completes the signed DOCX upload before navigating and caches the uploaded record", async () => {
  const { calls, cache } = gallery()
  await card(primary.title)
  click("上传 DOCX")
  const file = new File(["docx"], "本地报告.docx")
  fireEvent.change(screen.getByLabelText("DOCX 文件"), { target: { files: [file] } })
  expect(screen.getByLabelText<HTMLInputElement>("文档名称").value).toBe("本地报告")
  click("确认上传")
  await destination("uploaded")
  expect(
    calls.find(({ path, method }) => path === "documents" && method === "post")?.body,
  ).toMatchObject({
    title: "本地报告",
    defer_upload: true,
  })
  expect(objectFetch).toHaveBeenCalledWith("/objects/upload", {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  })
  expect(calls.find(({ path }) => path === "documents/uploaded/upload-complete")?.body).toEqual({
    upload_token: "signed",
  })
  expect(cache.getQueryData(documentListKey(space.id))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "uploaded", version: 3, storage_key: "uploaded.docx" }),
    ]),
  )
})

it("renames, archives, restores and deletes with the matching document mutations", async () => {
  const { calls, cache } = gallery()
  await card(primary.title)
  await menu(primary.title, "重命名")
  expect(screen.getByLabelText<HTMLInputElement>("文档名称").value).toBe(primary.title)
  const renamed = "更新后的报告"
  fill("文档名称", ` ${renamed} `)
  click("保存名称")
  await card(renamed)
  expect(screen.queryByRole("button", { name: primary.title })).toBeNull()

  await menu(renamed, "归档")
  await waitFor(() => expect(screen.queryByRole("button", { name: renamed })).toBeNull())
  tab("已归档")
  await card(renamed)
  await menu(renamed, "恢复文档")
  await waitFor(() => expect(screen.queryByRole("button", { name: renamed })).toBeNull())
  tab("文档")
  await card(renamed)

  click("列表视图")
  await menu(renamed, "删除文档")
  expect(await screen.findByRole("dialog", { name: "删除文档" })).toBeTruthy()
  click("确认删除")
  await waitFor(() => expect(screen.queryByRole("button", { name: renamed })).toBeNull())
  expect(
    calls
      .filter(({ path }) => path === "documents/paper")
      .map(({ method, body }) => [method, body]),
  ).toEqual([
    ["patch", { title: renamed }],
    ["patch", { status: "archived" }],
    ["patch", { status: "active" }],
    ["delete", undefined],
  ])
  expect(
    cache
      .getQueryData<DocumentInfo[]>(documentListKey(space.id))
      ?.some(({ id }) => id === primary.id),
  ).toBe(false)
  expect(screen.getByTestId("location").textContent).toBe("/workbench")
})

it("keeps a document in place and shows feedback when archiving fails", async () => {
  gallery({
    handler: ({ method, path }) => {
      if (method === "patch" && path === "documents/paper") failure(409, "archive_failed")
    },
  })
  await card(primary.title)
  await menu(primary.title, "归档")
  expect((await screen.findByRole("alert")).textContent).toContain("archive_failed")
  expect(region("文档列表").getByRole("button", { name: primary.title })).toBeTruthy()
})

it("reads and saves a memory file, and opens missing files as empty", async () => {
  let missing = false
  const { calls } = gallery({
    handler: ({ path }) => {
      if (missing && path === "memories/files/content") failure(404, "MEMORY_NOT_FOUND")
    },
  })
  await card(primary.title)
  click("/outline.md")
  expect((await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")).value).toBe("# 大纲")
  fill("记忆内容", "# 更新的大纲")
  click("保存记忆")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(
    calls.find(({ path, method }) => path === "memories/files" && method === "put")?.body,
  ).toEqual({
    path: "/outline.md",
    content_markdown: "# 更新的大纲",
  })
  click("/outline.md")
  expect((await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")).value).toBe("# 更新的大纲")
  click("关闭")
  tab("文档")
  missing = true
  click("空间记忆")
  fireEvent.click(await screen.findByRole("menuitem", { name: "/glossary.md" }))
  expect((await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")).value).toBe("")
  expect(screen.queryByRole("alert")).toBeNull()
})

it("allows viewers to browse documents and memory without any write requests", async () => {
  const { calls } = gallery({ viewer: true })
  await card(template.title)
  expect(screen.getByText("只读访问")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "新建文档" })).toBeNull()
  expect(screen.queryByRole("button", { name: "上传 DOCX" })).toBeNull()
  click(`更多操作：${template.title}`)
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
    "打开文档",
  ])
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "打开文档" }), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  tab("已归档")
  click(`更多操作：${archived.title}`)
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
    "打开文档",
  ])
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "打开文档" }), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  tab("全部")
  click("/outline.md")
  const memory = await screen.findByLabelText<HTMLTextAreaElement>("记忆内容")
  expect(memory.readOnly).toBe(true)
  expect(screen.queryByRole("button", { name: "保存记忆" })).toBeNull()
  click("关闭")
  await menu(template.title, "打开文档")
  await destination(template.id)
  expect(calls.some(({ path }) => path === "memories/files/content")).toBe(true)
  expect(calls.every(({ method }) => method === "get")).toBe(true)
  expect(objectFetch).not.toHaveBeenCalled()
})
