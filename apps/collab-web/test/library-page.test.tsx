// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { App } from "../src/App"
import {
  click,
  empty,
  fill,
  mount,
  session,
  tab,
  type Handler,
} from "../../../packages/ui/test/workbench-harness"

const docId = "b25fd57b-8580-451d-92f5-d791e6c96d0e"
const documents = "library/documents"
const detail = `${documents}/${docId}`
const chunks = `${detail}/chunks`
const viewModeKey = "collab-library:view-mode"
const doc = {
  id: docId,
  title: "Receiver Measurements",
  doc_type: "paper",
  mime_type: "application/pdf",
  authors: ["Alice Chen"],
  venue: "Signal Processing",
  published_year: 2026,
  doi: "10.1000/receiver",
  source_url: "https://example.org/source",
  page_count: 12,
  chunk_count: 21,
  triple_count: 3,
  version: 2,
}
const hit = {
  index: 1,
  chunk_id: "result-1",
  document_id: docId,
  document_title: doc.title,
  page_no: 4,
  section_path: "Results / Receiver",
  quote: "The receiver reports 62 dB.",
}

function library(role: "sys_admin" | "auditor" | "researcher" = "researcher", handler?: Handler) {
  const initial = session(role)
  return mount(
    <App />,
    "collab",
    "/library",
    (call) => {
      if (call.path === "auth/me") return { ...initial.user, workspaces: [] }
      if (handler) {
        const response = handler(call)
        if (response !== undefined) return response
      }
      if (call.path === documents) return { items: [doc], total: 21 }
      if (call.path === detail) return { document: doc }
      if (call.path === chunks) {
        return {
          items: [
            {
              id: `chunk-${call.query.page}`,
              page_no: 4,
              section_path: "Measurements",
              content_type: "formula",
              content: call.query.page === "1" ? "接收机信噪比" : "第二页切片",
              latex_content: String.raw`\frac{P_s}{P_n}`,
            },
          ],
          total: 21,
        }
      }
      return empty
    },
    initial,
  )
}

function clipboard() {
  const writeText = vi.fn<Clipboard["writeText"]>(async () => {})
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }))
  return writeText
}

async function choose(label: string, name: string) {
  const control = screen.getByRole("combobox", { name: label })
  fireEvent.keyDown(control, { key: "ArrowDown" })
  const option = await screen.findByRole("option", { name })
  fireEvent.pointerDown(option, { pointerType: "mouse" })
  fireEvent.click(option)
}

function findCatalogDocument() {
  return screen.findByRole("button", { name: doc.title }, { timeout: 4000 })
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

it("defaults to grid cards with document and publication information", async () => {
  library()
  const button = await findCatalogDocument()
  const switcher = within(screen.getByRole("group", { name: "视图方式" }))
  expect(switcher.getByRole("button", { name: "网格视图" }).getAttribute("aria-pressed")).toBe(
    "true",
  )
  expect(switcher.getByRole("button", { name: "列表视图" }).getAttribute("aria-pressed")).toBe(
    "false",
  )
  const card = screen.getByRole("article")
  expect(button.closest("article")).toBe(card)
  expect(within(card).getByText("PDF")).toBeTruthy()
  expect(within(card).getByTitle("Alice Chen · Signal Processing · 2026")).toBeTruthy()
  expect(within(card).getByText("12 页")).toBeTruthy()
})

it("persists the selected catalog view across mounts", async () => {
  library()
  await findCatalogDocument()
  click("列表视图")
  expect(screen.getByRole("button", { name: "列表视图", pressed: true })).toBeTruthy()
  expect(screen.getByRole("button", { name: "网格视图", pressed: false })).toBeTruthy()
  expect((await findCatalogDocument()).closest('[data-slot="list-row"]')).toBeTruthy()
  expect(screen.queryByRole("article")).toBeNull()
  expect(localStorage.getItem(viewModeKey)).toBe("list")

  cleanup()
  library()
  expect((await findCatalogDocument()).closest('[data-slot="list-row"]')).toBeTruthy()
  expect(screen.getByRole("button", { name: "列表视图", pressed: true })).toBeTruthy()

  click("网格视图")
  expect(screen.getByRole("button", { name: "网格视图", pressed: true })).toBeTruthy()
  expect((await findCatalogDocument()).closest("article")).toBeTruthy()
  expect(localStorage.getItem(viewModeKey)).toBe("grid")
})

it.each([
  ["网格视图", "article"],
  ["列表视图", '[data-slot="list-row"]'],
])("selects the document and restores focus in %s", async (mode, selector) => {
  library()
  await findCatalogDocument()
  click(mode)
  const button = await findCatalogDocument()
  const item = button.closest(selector)
  fireEvent.click(button)
  await within(screen.getByRole("complementary", { name: "文献详情" })).findByText(doc.doi)
  expect(item?.getAttribute("data-selected")).toBe("true")
  expect(button.getAttribute("aria-expanded")).toBe("true")

  click("关闭文献详情")
  expect(screen.queryByRole("complementary", { name: "文献详情" })).toBeNull()
  expect(item?.getAttribute("data-selected")).toBe("false")
  expect(button.getAttribute("aria-expanded")).toBe("false")
  expect(document.activeElement).toBe(button)
})

it("restores focus to the selected document in the new view after switching with details open", async () => {
  library()
  fireEvent.click(await findCatalogDocument())
  click("列表视图")
  const button = await findCatalogDocument()
  expect(button.closest('[data-slot="list-row"]')?.getAttribute("data-selected")).toBe("true")
  click("关闭文献详情")
  expect(document.activeElement).toBe(button)
})

it("shows the view switcher only on the catalog tab", async () => {
  library()
  await findCatalogDocument()
  click("列表视图")
  for (const name of ["知识检索", "溯源问答"]) {
    tab(name)
    expect(screen.queryByRole("group", { name: "视图方式" })).toBeNull()
    expect(screen.queryByRole("button", { name: /^(网格|列表)视图$/ })).toBeNull()
  }
  tab("文献目录")
  expect(screen.getByRole("group", { name: "视图方式" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "列表视图", pressed: true })).toBeTruthy()
})

it("loads, searches, filters, pages, and refreshes the catalog", async () => {
  const { calls } = library("researcher", (call) => {
    if (call.path === documents && call.query.doc_type === "standard") return empty
  })
  await findCatalogDocument()
  expect(screen.getByText("Alice Chen · Signal Processing · 2026")).toBeTruthy()
  click("下一页")
  await waitFor(() => expect(calls.at(-1)?.query).toMatchObject({ page: "2", page_size: "20" }))
  await screen.findByText("2 / 2")
  fill("文献关键词", " Receiver ")
  click("搜索")
  await waitFor(() => expect(calls.at(-1)?.query).toMatchObject({ q: "Receiver", page: "1" }))
  await screen.findByRole("button", { name: doc.title })
  await choose("文献类型", "标准")
  await screen.findByText("未找到匹配的文献")
  expect(calls.at(-1)?.query).toMatchObject({ q: "Receiver", doc_type: "standard", page: "1" })
  click("清除筛选")
  await screen.findByRole("button", { name: doc.title })
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "刷新文献目录" }).disabled).toBe(
      false,
    ),
  )
  const beforeRefresh = calls.length
  click("刷新文献目录")
  await waitFor(() => expect(calls).toHaveLength(beforeRefresh + 1))
  expect(calls.at(-1)?.path).toBe(documents)
})

it("browses document details and chunks and copies each citation format", async () => {
  const writeText = clipboard()
  library()
  const row = await findCatalogDocument()
  fireEvent.click(row)
  const panel = within(await screen.findByRole("complementary", { name: "文献详情" }))
  await panel.findByText(doc.doi)
  expect(panel.getByRole("link", { name: "查看来源" }).getAttribute("href")).toBe(doc.source_url)
  const parsed = within(panel.getByRole("region", { name: "解析切片" }))
  await parsed.findByText("接收机信噪比")
  expect(parsed.getByLabelText("LaTeX 公式").textContent).toBe(String.raw`\frac{P_s}{P_n}`)
  fireEvent.click(parsed.getByRole("button", { name: "下一页" }))
  await parsed.findByText("第二页切片")

  click("复制引文")
  await panel.findByText("已复制引文")
  const gb = writeText.mock.calls[0]
  await choose("引文格式", "IEEE")
  click("复制引文")
  await panel.findByText("已复制引文")
  expect(writeText).toHaveBeenNthCalledWith(2, expect.stringContaining(doc.title))
  expect(writeText.mock.calls[1]).not.toEqual(gb)
  await choose("引文格式", "BibTeX")
  click("复制引文")
  await panel.findByText("已复制引文")
  expect(writeText).toHaveBeenNthCalledWith(3, expect.stringMatching(/^@article\{/i))
  click("关闭文献详情")
  expect(screen.queryByRole("complementary", { name: "文献详情" })).toBeNull()
  expect(document.activeElement).toBe(row)
})

it("opens the details in a closable drawer on narrow screens", async () => {
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media),
  )
  library()
  const row = await findCatalogDocument()
  fireEvent.click(row)
  const drawer = within(await screen.findByRole("dialog", { name: "文献详情" }))
  await drawer.findByText(doc.doi)
  fireEvent.click(drawer.getByRole("button", { name: "关闭文献详情" }))
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "文献详情" })).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(row))
})

it("retrieves matching passages and opens or copies the source", async () => {
  const writeText = clipboard()
  const { calls } = library("researcher", (call) => {
    if (call.path === "library/retrieve") {
      return { items: [hit], channel_status: { keyword: "ok", vector: "disabled", graph: "error" } }
    }
  })
  await screen.findByRole("tab", { name: "知识检索" })
  tab("知识检索")
  fill("检索词", "receiver")
  fireEvent.change(screen.getByRole("spinbutton", { name: "返回条数" }), { target: { value: "3" } })
  await choose("文献类型", "论文")
  click("开始检索")
  await screen.findByText(hit.quote)
  expect(calls.find((call) => call.path === "library/retrieve")?.body).toEqual({
    query: "receiver",
    top_k: 3,
    doc_types: ["paper"],
  })
  const channels = within(screen.getByRole("group", { name: "检索通道状态" }))
  for (const status of ["正常", "已关闭", "异常"]) expect(channels.getByText(status)).toBeTruthy()
  click("复制引文")
  await screen.findByText("已复制引文")
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining(doc.title))
  click("查看文献")
  await within(screen.getByRole("complementary", { name: "文献详情" })).findByText(doc.doi)
})

it("shows a grounded answer and opens the cited document", async () => {
  const { calls } = library("researcher", (call) => {
    if (call.path === "library/qa") return { answer: "接收机报告了 62 dB。[1]", citations: [hit] }
  })
  await screen.findByRole("tab", { name: "溯源问答" })
  tab("溯源问答")
  fill("研究问题", "接收机的信噪比是多少？")
  click("生成回答")
  await screen.findByText("接收机报告了 62 dB。[1]")
  expect(calls.find((call) => call.path === "library/qa")?.body).toEqual({
    query: "接收机的信噪比是多少？",
    top_k: 8,
  })
  click(`[1] ${doc.title}`)
  await within(screen.getByRole("complementary", { name: "文献详情" })).findByText(doc.doi)
})

it.each(["sys_admin", "auditor", "researcher"] as const)(
  "explains a degraded connection for %s",
  async (role) => {
    library(role, (call) => {
      if (call.path === documents)
        return { ...empty, degraded: true, reason: "KB connection is not configured" }
    })
    await screen.findByText("尚未配置知识库连接")
    expect(screen.getByRole("alert").textContent).toContain("知识库暂不可用")
    const link = screen.queryByRole("link", { name: "查看知识库连接" })
    if (role === "researcher") expect(link).toBeNull()
    else expect(link?.getAttribute("href")).toBe("/admin/kb-connection")
  },
)
