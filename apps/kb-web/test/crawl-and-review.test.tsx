// @vitest-environment jsdom
import { expect, it } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import type {
  KbConflictInfo,
  KbCrawlRunInfo,
  KbDocumentChunkInfo,
  KbDocumentDetail,
  KbGlossaryTermInfo,
  KbSourceInfo,
  KbTripleInfo,
} from "@workspace/api-client/kb"
import {
  click,
  empty,
  fill,
  mount,
  session,
  tab,
  type Call,
  type Handler,
} from "../../../packages/ui/test/workbench-harness"
import { App } from "../src/App"
import { storageUrl } from "../src/lib/kb-api"

const at = "2026-11-30T08:00:00Z"
const sourceId = "00000000-0000-4000-8000-000000000001"
const runId = "00000000-0000-4000-8000-000000000002"
const docId = "00000000-0000-4000-8000-000000000003"
const chunkId = "00000000-0000-4000-8000-000000000004"
const figureId = "00000000-0000-4000-8000-000000000005"
const tripleId = "00000000-0000-4000-8000-000000000006"
const termId = "00000000-0000-4000-8000-000000000007"
const conflictId = "00000000-0000-4000-8000-000000000008"
const tableId = "00000000-0000-4000-8000-000000000009"
const documentPath = "kb/documents/" + docId
const chunkPath = "kb/chunks/" + chunkId
const triplePath = "kb/triples/" + tripleId
const resolvePath = "kb/conflicts/" + conflictId + "/resolve"

const source: KbSourceInfo = {
  id: sourceId,
  name: "Crossref Signal",
  source_type: "crossref",
  base_url: "https://example.test",
  cron_expr: "0 3 * * *",
  rate_limit_rpm: 30,
  config: {},
  enabled: true,
  created_by_id: null,
  last_run_at: at,
  created_at: at,
  updated_at: at,
}
const run: KbCrawlRunInfo = {
  id: runId,
  source_id: sourceId,
  status: "failed",
  trigger_type: "scheduled",
  celery_task_id: "celery-crossref-44",
  error_message: "上游请求超时",
  stats: {},
  triggered_by_id: null,
  started_at: at,
  finished_at: at,
  created_at: at,
  fetched_count: 5,
  ingested_count: 2,
  deduped_count: 1,
  failed_count: 2,
}
const document: KbDocumentDetail = {
  id: docId,
  title: "接收机信噪比研究",
  doc_type: "paper",
  authors: ["陈砚"],
  venue: "Signal Processing",
  published_year: 2026,
  doi: null,
  external_id: null,
  source_url: "",
  source_id: sourceId,
  crawl_run_id: runId,
  file_name: "receiver.pdf",
  mime_type: "application/pdf",
  sha256: "abcdef1234567890",
  parse_status: "parsed",
  review_status: "pending",
  page_count: 3,
  chunk_count: 3,
  triple_count: 1,
  open_conflict_count: 1,
  version: 1,
  provenance: {},
  created_at: at,
  updated_at: at,
}
const formula: KbDocumentChunkInfo = {
  id: chunkId,
  document_id: docId,
  chunk_index: 0,
  content_type: "formula",
  section_path: "2. 噪声模型",
  content: "信噪比公式",
  latex_content: "$$x^2 + y^2$$",
  structured_data: {},
  page_no: 3,
  bbox: [25, 90, 490, 140],
  figure_oss_key: null,
  has_embedding: true,
  embedding_model: "bge-m3",
  version: 1,
}
const table: KbDocumentChunkInfo = {
  ...formula,
  id: tableId,
  chunk_index: 1,
  content_type: "table",
  page_no: 2,
  latex_content: null,
  structured_data: {
    headers: ["参数", "观测值"],
    rows: [["信噪比", "18.5 dB"]],
    continued_pages: [2, 3],
  },
}
const figure: KbDocumentChunkInfo = {
  ...formula,
  id: figureId,
  chunk_index: 2,
  content_type: "figure",
  latex_content: null,
  bbox: [25, 150, 490, 275],
  figure_oss_key: "kb/figures/receiver.png",
  structured_data: {
    vl_summary: { title: "接收链路", chart_type: "框图", summary: "框图包含滤波器" },
  },
}
const triple: KbTripleInfo = {
  id: tripleId,
  subject_name: "接收机",
  subject_type: "Device",
  predicate: "ACHIEVES",
  object_name: "信噪比",
  object_type: "Metric",
  metric_value: "18.5",
  metric_unit: "dB",
  condition: "25 °C",
  confidence: 0.94,
  document_id: docId,
  chunk_id: chunkId,
  page_no: 3,
  bbox: [25, 90, 490, 140],
  age_edge_id: null,
  review_status: "pending",
  reviewed_by_id: null,
  version: 1,
}
const term: KbGlossaryTermInfo = {
  id: termId,
  canonical_name: "信噪比",
  aliases: ["SNR", "Signal-to-Noise Ratio"],
  category: "metric",
  unit: "dB",
  description: "信号与噪声的比率",
  review_status: "approved",
  updated_by_id: null,
}
const conflict: KbConflictInfo = {
  id: conflictId,
  subject_name: "接收机",
  predicate: "ACHIEVES",
  metric_key: "receiver.snr",
  triple_a_id: tripleId,
  triple_b_id: tripleId,
  value_a: "18.5 dB",
  value_b: "21.0 dB",
  severity: "high",
  resolution_status: "open",
  resolution_note: "",
  resolved_by_id: null,
  resolved_at: null,
}

function asRole(
  role: "kb_admin" | "kb_editor" | "kb_viewer",
  path: string,
  handle: Handler = () => empty,
) {
  const initial = session(role)
  return mount(
    <App />,
    "kb",
    path,
    (call) => (call.path === "auth/me" ? initial.user : handle(call)),
    initial,
  )
}

function page<T>(...items: T[]) {
  return { items, total: items.length }
}

function crawlAdminRequest(call: Call) {
  return call.path.startsWith("kb/sources") || call.path.startsWith("kb/crawl-runs")
}

function request(calls: Call[], method: string, path: string) {
  return calls.find((call) => call.method === method && call.path === path)
}

function absentButtons(...names: string[]) {
  for (const name of names) expect(screen.queryByRole("button", { name })).toBeNull()
}

function reviewHandler(): Handler {
  let doc = { ...document }
  let chunk = { ...formula }
  let currentTriple = { ...triple }
  let terms = [term]
  let currentConflict = { ...conflict }
  return ({ method, path, body }) => {
    if (path === documentPath + "/parse") {
      doc = { ...doc, parse_status: "parsing" }
      return { document_id: docId, celery_task_id: "parse-345" }
    }
    if (path === documentPath + "/review") {
      doc = { ...doc, ...(body as { review_status: string }) }
      return doc
    }
    if (path === chunkPath && method === "patch") {
      chunk = { ...chunk, ...(body as Pick<KbDocumentChunkInfo, "latex_content">), version: 2 }
      return chunk
    }
    if (path === triplePath && method === "patch") {
      currentTriple = {
        ...currentTriple,
        ...(body as Pick<KbTripleInfo, "review_status">),
        age_edge_id: "age-22",
      }
      return currentTriple
    }
    if (path === "kb/glossary" && method === "post") {
      const added = { ...term, ...(body as Partial<KbGlossaryTermInfo>), id: "term-created" }
      terms = [...terms, added]
      return added
    }
    if (path === resolvePath) {
      currentConflict = {
        ...currentConflict,
        ...(body as Pick<KbConflictInfo, "resolution_status" | "resolution_note">),
      }
      return currentConflict
    }
    if (path === "kb/documents") return page(doc)
    if (path === documentPath) return doc
    if (path === documentPath + "/chunks") return page(chunk, table, figure)
    if (path === documentPath + "/download-url")
      return { url: "/api/v1/storage/signed/kb%2Fdocs%2Freceiver.pdf?exp=9999999999&sig=test" }
    if (path === "kb/chunks/" + figureId + "/figure-url")
      return { url: "/api/v1/storage/signed/kb%2Ffigures%2Freceiver.png?exp=9999999999&sig=test" }
    if (path === "kb/versions")
      return page({
        id: "version-1",
        version_no: 1,
        created_at: at,
        change_reason: "初始抽取",
        snapshot: { latex_content: formula.latex_content },
      })
    if (path === "kb/triples") return page(currentTriple)
    if (path === "kb/glossary") return page(...terms)
    if (path === "kb/conflicts") return page(currentConflict)
    return empty
  }
}

it("adds role-filtered overview entry points, breadcrumbs and command navigation", async () => {
  asRole("kb_viewer", "/", reviewHandler())
  const heading = screen.getByRole("heading", { level: 1, name: "知识库" })
  const topbar = heading.closest<HTMLElement>('[data-slot="workbench-topbar"]')!
  expect(topbar.querySelector('[data-slot="topbar-breadcrumb"]')?.textContent).toBe("工作台")
  const shortcuts = screen.getByRole("region", { name: "快捷入口" })
  expect(within(shortcuts).getByRole("link", { name: "知识审核" }).getAttribute("href")).toBe(
    "/review",
  )
  expect(within(shortcuts).queryByRole("link", { name: "采集与上传" })).toBeNull()
  await within(shortcuts).findAllByText("1")
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  const dialog = await screen.findByRole("dialog")
  expect(within(dialog).queryByRole("button", { name: "采集与上传" })).toBeNull()
  fireEvent.click(within(dialog).getByRole("button", { name: "知识审核" }))
  await screen.findByRole("heading", { name: "知识审核" })
  expect(screen.getByTestId("location").textContent).toBe("/review")
})

it("blocks viewers from the crawl route without starting admin requests", async () => {
  const { calls } = asRole("kb_viewer", "/crawl")
  await screen.findByText("403 无访问权限")
  expect(screen.queryByRole("link", { name: "采集与上传" })).toBeNull()
  expect(screen.queryByRole("tab", { name: "采集任务" })).toBeNull()
  absentButtons("上传文件")
  expect(calls.some(crawlAdminRequest)).toBe(false)
  expect(request(calls, "post", "kb/documents/upload")).toBeUndefined()
})

it("shows editors only the tasks tab and the upload guidance without admin requests", async () => {
  const { calls } = asRole("kb_editor", "/crawl")
  const tasks = await screen.findByRole("tab", { name: "采集任务", selected: true })
  expect(screen.getAllByRole("tab")).toEqual([tasks])
  const upload = screen.getByRole("button", { name: "上传文件" })
  expect(upload.closest('[data-slot="workbench-topbar"]')).toBeTruthy()
  const panel = screen.getByRole("tabpanel", { name: "采集任务" })
  expect(within(panel).getByText(/点击右上角「上传文件」导入 PDF/)).toBeTruthy()
  expect(within(panel).queryByRole("region", { name: "本次上传结果" })).toBeNull()
  expect(calls.some(crawlAdminRequest)).toBe(false)
})

it("shows a concise source list and a single create button in the active topbar", async () => {
  const rows: KbSourceInfo[] = [
    { ...source, config: { query: "signal processing" } },
    {
      ...source,
      id: "arxiv",
      name: "arXiv DSP",
      source_type: "arxiv",
      cron_expr: "0 3 * * 1",
      config: { search_query: "all:receiver" },
    },
    {
      ...source,
      id: "web",
      name: "PDF 文献",
      source_type: "crawlee",
      cron_expr: "0 */12 * * *",
      config: { seed_urls: ["https://example.test/a.pdf", "https://example.test/b.pdf"] },
    },
    {
      ...source,
      id: "web-fallback",
      name: "站点采集",
      source_type: "crawlee",
      cron_expr: null,
    },
    {
      ...source,
      id: "web-empty",
      name: "无抓取地址",
      source_type: "crawlee",
      base_url: "",
      cron_expr: null,
    },
    {
      ...source,
      id: "openalex",
      name: "学术检索",
      source_type: "openalex",
      cron_expr: "15 4 * * 1",
    },
  ]
  const { calls } = asRole("kb_admin", "/crawl", ({ path }) =>
    path === "kb/sources" ? page(...rows) : empty,
  )
  await screen.findByRole("tab", { name: "采集任务", selected: true })
  expect(screen.getAllByRole("tab").map((item) => item.textContent)).toEqual(["采集任务", "采集源"])
  expect(screen.getByRole("button", { name: "上传文件" })).toBeTruthy()
  absentButtons("新建采集源")
  expect(request(calls, "get", "kb/sources")).toBeUndefined()

  tab("采集源")
  const table = await screen.findByRole("table", { name: "采集源" })
  absentButtons("上传文件")
  const createButtons = screen.getAllByRole("button", { name: "新建采集源" })
  expect(createButtons).toHaveLength(1)
  expect(createButtons[0]?.closest('[data-slot="workbench-topbar"]')).toBeTruthy()
  const panel = screen.getByRole("tabpanel", { name: "采集源" })
  expect(panel.querySelector('[data-slot="list-group-header"]')?.textContent).toBe("采集源 6")
  for (const label of ["数据源总数", "已启用调度", "支持协议"]) {
    expect(within(panel).queryByText(label)).toBeNull()
  }
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent),
  ).toEqual(["名称", "类型", "采集目标", "调度计划", "上次运行", "启用", "操作"])
  const rowDetails = [
    [source.name, "Crossref", "signal processing", "每天 03:00 UTC"],
    ["arXiv DSP", "arXiv", "all:receiver", "每周一 03:00 UTC"],
    ["PDF 文献", "Crawlee", "https://example.test/a.pdf 等 2 个链接", "每 12 小时"],
    ["站点采集", "Crawlee", source.base_url, "手动触发"],
    ["无抓取地址", "Crawlee", "—", "手动触发"],
    ["学术检索", "OpenAlex", "默认检索", "15 4 * * 1"],
  ] as const
  for (const [name, type, target, schedule] of rowDetails) {
    const cells = within(table)
      .getByRole("row", { name: new RegExp(name) })
      .querySelectorAll("td")
    expect(
      Array.from(cells)
        .slice(0, 4)
        .map((cell) => cell.textContent),
    ).toEqual([name, type, target, schedule])
  }
  expect(within(table).getByText("15 4 * * 1").classList.contains("font-mono")).toBe(true)
  tab("采集任务")
  absentButtons("新建采集源")
  expect(screen.getByRole("button", { name: "上传文件" })).toBeTruthy()
})

async function openNewSource(name: string) {
  await screen.findByRole("tab", { name: "采集任务", selected: true })
  tab("采集源")
  fireEvent.click(await screen.findByRole("button", { name: "新建采集源" }))
  const dialog = within(await screen.findByRole("dialog", { name: "新建采集源" }))
  fill("采集源名称", name)
  return dialog
}

it("creates an academic source with a preset schedule and default advanced settings", async () => {
  const { calls } = asRole("kb_admin", "/crawl", () => empty)
  const dialog = await openNewSource("arXiv DSP")
  const type = dialog.getByLabelText<HTMLSelectElement>("采集源类型")
  expect(Array.from(type.options, (option) => option.text)).toEqual([
    "OpenAlex 学术检索",
    "arXiv 预印本",
    "Crossref 文献元数据",
    "AMiner 学术搜索",
    "网页与直链抓取 (Crawlee)",
  ])
  expect(dialog.getByLabelText<HTMLSelectElement>("调度计划").selectedOptions[0].text).toBe(
    "仅手动触发",
  )
  expect(dialog.queryByLabelText("Cron 表达式（UTC）")).toBeNull()
  expect(dialog.getByLabelText<HTMLInputElement>("单次抓取上限").value).toBe("25")
  const details = dialog.getByText("高级设置（可选）").closest("details")!
  expect(details.open).toBe(false)
  const baseUrl = dialog.getByLabelText<HTMLInputElement>("基础 URL")
  expect(baseUrl.placeholder).toBe("留空默认使用 https://api.openalex.org")
  fill("采集源类型", "arxiv")
  expect(baseUrl.placeholder).toBe("留空默认使用 https://export.arxiv.org/api/query")
  fill("检索关键词", " all:signal ")
  fill("单次抓取上限", "50")
  fill("调度计划", "0 3 * * 1")
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "post", "kb/sources")?.body).toEqual({
    name: "arXiv DSP",
    source_type: "arxiv",
    base_url: "",
    cron_expr: "0 3 * * 1",
    rate_limit_rpm: 30,
    config: { query: "all:signal", max_results: 50 },
    enabled: true,
  })
})

it("validates custom Cron and additional JSON and merges structured settings first", async () => {
  const { calls } = asRole("kb_admin", "/crawl", () => empty)
  const dialog = await openNewSource("Crossref DSP")
  fill("采集源类型", "crossref")
  fill("检索关键词", "receiver")
  fill("调度计划", "custom")
  fill("Cron 表达式（UTC）", "99 4 * * 1")
  click("保存")
  await dialog.findByText(/Cron 表达式应为有效的五段 UTC 调度表达式/)
  expect(request(calls, "post", "kb/sources")).toBeUndefined()

  fill("Cron 表达式（UTC）", " 15  4 * * 1 ")
  const advanced = dialog.getByText("高级设置（可选）")
  fireEvent.click(advanced)
  expect(advanced.closest("details")?.open).toBe(true)
  fill("基础 URL", "https://example.test/crossref")
  fill("速率限制（RPM）", "42")
  fill("附加配置（JSON，可选）", "{")
  click("保存")
  await dialog.findByText("附加配置必须是有效的 JSON 对象")
  fill("附加配置（JSON，可选）", "[]")
  click("保存")
  await dialog.findByText("附加配置必须是 JSON 对象")
  expect(request(calls, "post", "kb/sources")).toBeUndefined()

  fill(
    "附加配置（JSON，可选）",
    '{"query":"ignored","search_query":"ignored","max_results":999,"mailto":"kb@example.test"}',
  )
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "post", "kb/sources")?.body).toEqual({
    name: "Crossref DSP",
    source_type: "crossref",
    base_url: "https://example.test/crossref",
    cron_expr: "15 4 * * 1",
    rate_limit_rpm: 42,
    config: { query: "receiver", max_results: 25, mailto: "kb@example.test" },
    enabled: true,
  })
})

it("validates each Crawlee link and saves trimmed nonempty lines", async () => {
  const { calls } = asRole("kb_admin", "/crawl", () => empty)
  const dialog = await openNewSource("PDF 文献")
  fill("采集源类型", "crawlee")
  expect(dialog.queryByLabelText("检索关键词")).toBeNull()
  const seedLabel = "抓取链接（每行一个 URL）"
  click("保存")
  await dialog.findByText("请填写至少一个抓取链接或基础 URL")
  fill(seedLabel, "https://example.test/a.pdf\nftp://example.test/b.pdf")
  click("保存")
  await dialog.findByText("抓取链接必须是有效的 http 或 https 链接")
  expect(request(calls, "post", "kb/sources")).toBeUndefined()

  fill(seedLabel, "  https://example.test/a.pdf \n\n http://example.test/b.pdf  ")
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "post", "kb/sources")?.body).toEqual({
    name: "PDF 文献",
    source_type: "crawlee",
    base_url: "",
    cron_expr: null,
    rate_limit_rpm: 30,
    config: {
      seed_urls: ["https://example.test/a.pdf", "http://example.test/b.pdf"],
      max_results: 25,
    },
    enabled: true,
  })
})

it("uses the Crawlee base URL when the links field is empty", async () => {
  const { calls } = asRole("kb_admin", "/crawl", () => empty)
  const dialog = await openNewSource("站点采集")
  fill("采集源类型", "crawlee")
  fireEvent.click(dialog.getByText("高级设置（可选）"))
  fill("基础 URL", "ftp://example.test")
  click("保存")
  await dialog.findByText("基础 URL 必须是有效的 http 或 https 链接")

  fill("基础 URL", "https://example.test")
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "post", "kb/sources")?.body).toMatchObject({
    source_type: "crawlee",
    base_url: "https://example.test",
    cron_expr: null,
    config: { max_results: 25 },
  })
  expect(request(calls, "post", "kb/sources")?.body).not.toHaveProperty("config.seed_urls")
})

it("edits a source, normalizes legacy keywords, and preserves additional configuration", async () => {
  const legacy = {
    ...source,
    source_type: "arxiv",
    name: "arXiv DSP",
    base_url: "",
    cron_expr: "15 4 * * 1",
    config: { search_query: "all:signal", max_results: 80, mailto: "kb@example.test" },
  }
  const { calls } = asRole("kb_admin", "/crawl", ({ path }) => {
    if (path === "kb/sources") return page(legacy)
    if (path === "kb/sources/" + sourceId) return legacy
    return empty
  })
  tab("采集源")
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }))
  const dialog = within(await screen.findByRole("dialog", { name: "编辑采集源" }))
  expect(dialog.getByLabelText<HTMLInputElement>("采集源名称").readOnly).toBe(true)
  expect(dialog.getByLabelText<HTMLSelectElement>("采集源类型").disabled).toBe(true)
  expect(dialog.getByLabelText<HTMLInputElement>("检索关键词").value).toBe("all:signal")
  expect(dialog.getByLabelText<HTMLInputElement>("单次抓取上限").value).toBe("80")
  expect(dialog.getByLabelText<HTMLSelectElement>("调度计划").value).toBe("custom")
  expect(dialog.getByLabelText<HTMLInputElement>("Cron 表达式（UTC）").value).toBe("15 4 * * 1")
  expect(dialog.getByText("高级设置（可选）").closest("details")?.open).toBe(true)
  const extra = dialog.getByLabelText<HTMLTextAreaElement>("附加配置（JSON，可选）")
  expect(JSON.parse(extra.value)).toEqual({ mailto: "kb@example.test" })

  fill("检索关键词", "all:receiver")
  fill("调度计划", "")
  expect(dialog.queryByLabelText("Cron 表达式（UTC）")).toBeNull()
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "patch", "kb/sources/" + sourceId)?.body).toEqual({
    base_url: "",
    cron_expr: null,
    rate_limit_rpm: 30,
    config: { query: "all:receiver", max_results: 80, mailto: "kb@example.test" },
  })
})

it("keeps legacy batch upload sources editable", async () => {
  const legacy = {
    ...source,
    source_type: "batch_upload",
    config: { extensions: [".pdf"], max_results: 50 },
  }
  const { calls } = asRole("kb_admin", "/crawl", ({ path }) => {
    if (path === "kb/sources") return page(legacy)
    if (path === "kb/sources/" + sourceId) return legacy
    return empty
  })
  tab("采集源")
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }))
  const dialog = within(await screen.findByRole("dialog", { name: "编辑采集源" }))
  const type = dialog.getByLabelText<HTMLSelectElement>("采集源类型")
  expect(type.value).toBe("batch_upload")
  expect(type.selectedOptions[0].text).toBe("批量上传")
  expect(dialog.queryByLabelText("单次抓取上限")).toBeNull()
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "patch", "kb/sources/" + sourceId)?.body).toMatchObject({
    config: legacy.config,
    cron_expr: source.cron_expr,
  })
})

it("lets administrators disable and enable sources, dispatch and retry runs", async () => {
  let row = { ...source }
  let runs = [run]
  const sourcePath = "kb/sources/" + sourceId
  const { calls } = asRole("kb_admin", "/crawl", ({ method, path, body }) => {
    if (path === "kb/sources") return page(row)
    if (path === sourcePath && method === "patch") {
      row = { ...row, ...(body as { enabled: boolean }) }
      return row
    }
    if (path === sourcePath + "/trigger") return run
    if (path === "kb/crawl-runs/" + runId + "/retry") {
      runs = [{ ...run, status: "pending", celery_task_id: "celery-crossref-retry" }]
      return runs[0]
    }
    if (path === "kb/crawl-runs") return page(...runs)
    return empty
  })
  await screen.findByText("celery-crossref-44")
  tab("采集源")
  const enabled = await screen.findByRole("switch", { name: source.name + " 启用" })
  fireEvent.click(enabled)
  await waitFor(() => expect(enabled.getAttribute("aria-checked")).toBe("false"))
  await waitFor(() => expect(enabled.hasAttribute("disabled")).toBe(false))
  fireEvent.click(enabled)
  await waitFor(() => expect(enabled.getAttribute("aria-checked")).toBe("true"))
  await waitFor(() => expect(enabled.hasAttribute("disabled")).toBe(false))
  expect(
    calls
      .filter((call) => call.method === "patch" && call.path === sourcePath)
      .map((call) => call.body),
  ).toEqual([{ enabled: false }, { enabled: true }])

  click("立即触发")
  await screen.findByText("上游请求超时")
  expect(request(calls, "post", sourcePath + "/trigger")).toBeDefined()
  expect(screen.getByRole("tab", { name: "采集任务" }).getAttribute("aria-selected")).toBe("true")
  absentButtons("新建采集源")
  click("重跑任务")
  await screen.findByText("celery-crossref-retry")
  expect(request(calls, "post", "kb/crawl-runs/" + runId + "/retry")).toBeDefined()
  expect(
    calls.filter((call) => call.method === "get" && call.path === "kb/crawl-runs"),
  ).toHaveLength(3)
})

it.each(["kb_admin", "kb_editor"] as const)(
  "uploads PDF and ZIP from the tasks dialog and shows the result for %s",
  async (role) => {
    const review = reviewHandler()
    const uploadRun = { ...run, celery_task_id: "celery-upload" }
    const documentsKey = ["kb", "documents", "list"]
    const { calls, cache } = asRole(role, "/crawl", (call) => {
      if (call.path === "kb/documents/upload")
        return {
          fetched_count: 4,
          ingested_count: 1,
          deduped_count: 2,
          failed_count: 1,
          run: uploadRun,
          documents: [document],
          errors: ["invalid.pdf · INVALID_PDF"],
        }
      if (call.path === "kb/crawl-runs") {
        return request(calls, "post", "kb/documents/upload") ? page(uploadRun) : empty
      }
      return review(call)
    })
    cache.setQueryData(documentsKey, empty)
    if (role === "kb_admin") await screen.findByText("暂无记录")

    click("上传文件")
    const dialog = within(await screen.findByRole("dialog", { name: "上传文件" }))
    const pdf = new File(["pdf"], "receiver.pdf", { type: "application/pdf" })
    const zip = new File(["zip"], "models.zip", { type: "application/zip" })
    const fileInput = dialog.getByLabelText<HTMLInputElement>("批量上传文件")
    expect(fileInput.accept).toBe(".pdf,.zip,.md,.txt")
    expect(fileInput.multiple).toBe(true)
    fireEvent.change(fileInput, { target: { files: [pdf, zip] } })
    fill("文献类型", "report")
    fill("刊物 / 来源", "Signal Lab")
    fill("发表年份", "2026")
    fireEvent.submit(dialog.getByRole<HTMLButtonElement>("button", { name: "开始上传" }).form!)
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "正在上传…" }).disabled).toBe(true)
    fireEvent.click(dialog.getByRole("button", { name: "关闭" }))
    fireEvent.keyDown(screen.getByRole("dialog", { name: "上传文件" }), { key: "Escape" })
    expect(screen.getByRole("dialog", { name: "上传文件" })).toBeTruthy()

    const panel = within(await screen.findByRole("tabpanel", { name: "采集任务" }))
    const result = await panel.findByRole("region", { name: "本次上传结果" })
    expect(screen.queryByRole("dialog", { name: "上传文件" })).toBeNull()
    expect(result.getAttribute("aria-live")).toBe("polite")
    for (const [label, count] of [
      ["抓取数", 4],
      ["新增入库数", 1],
      ["SHA-256 / MinHash 去重数", 2],
      ["失败数", 1],
    ] as const) {
      expect(within(result).getByText(label).parentElement?.textContent).toBe(label + count)
    }
    expect(within(result).getByText("invalid.pdf · INVALID_PDF")).toBeTruthy()
    const body = request(calls, "post", "kb/documents/upload")?.body
    expect(body).toBeInstanceOf(FormData)
    if (!(body instanceof FormData)) throw new Error("Expected multipart FormData")
    expect(body.getAll("files")).toEqual([pdf, zip])
    expect(body.get("doc_type")).toBe("report")
    expect(body.get("venue")).toBe("Signal Lab")
    expect(body.get("published_year")).toBe("2026")
    expect(cache.getQueryState(documentsKey)?.isInvalidated).toBe(true)
    const entry = within(result).getByRole("link", { name: document.title })
    expect(entry.getAttribute("href")).toBe("/review?document=" + docId)

    if (role === "kb_admin") {
      await panel.findByText("celery-upload")
      expect(
        calls.filter((call) => call.method === "get" && call.path === "kb/crawl-runs"),
      ).toHaveLength(2)
      fireEvent.click(within(result).getByRole("button", { name: "收起" }))
      expect(panel.queryByRole("region", { name: "本次上传结果" })).toBeNull()
    } else {
      expect(calls.some(crawlAdminRequest)).toBe(false)
      fireEvent.click(entry)
      await screen.findByRole("region", { name: "文献详情" })
      expect(screen.getByTestId("location").textContent).toBe("/review")
    }
  },
)

it("keeps document filters in the list and opens a full-height, independently scrollable detail", async () => {
  asRole("kb_viewer", "/review", reviewHandler())
  const list = await screen.findByRole("region", { name: "文献列表" })
  const controls = within(list)
  const keyword = controls.getByRole("searchbox", { name: "PGroonga 文献关键词" })
  expect(keyword.parentElement?.classList.contains("border-b")).toBe(true)
  for (const name of ["文献类型", "解析状态", "文献审核状态"]) {
    expect(controls.getByRole("combobox", { name })).toBeTruthy()
  }
  fireEvent.change(keyword, { target: { value: "信噪比" } })
  expect(controls.getByRole("button", { name: "清除筛选" })).toBeTruthy()
  expect(list.classList.contains("xl:overflow-y-auto")).toBe(false)

  const link = await controls.findByRole("link", { name: document.title })
  fireEvent.click(link)
  const sidebar = screen.getByRole("complementary", { name: "文献详情侧栏" })
  const detail = within(sidebar).getByRole("region", { name: "文献详情" })
  const close = within(detail).getByRole("button", { name: "关闭文献详情" })
  expect(within(detail).getByRole("status").textContent).toBe("正在加载…")
  expect([...sidebar.classList]).toEqual(
    expect.arrayContaining([
      "xl:h-full",
      "xl:min-h-0",
      "xl:overflow-y-auto",
      "max-xl:fixed",
      "max-xl:inset-y-0",
      "max-xl:overflow-y-auto",
    ]),
  )
  expect([...list.classList]).toEqual(expect.arrayContaining(["xl:h-full", "xl:overflow-y-auto"]))
  expect([...list.parentElement!.classList]).toEqual(
    expect.arrayContaining(["xl:grid", "xl:h-full", "xl:min-h-0", "xl:overflow-hidden"]),
  )
  const panel = screen.getByRole("tabpanel", { name: "文献切片" })
  expect([...panel.classList]).toEqual(
    expect.arrayContaining(["min-h-0", "flex-1", "overflow-auto"]),
  )
  expect(window.document.activeElement).toBe(sidebar)

  const title = await within(detail).findByRole("heading", { name: document.title })
  const header = close.parentElement!
  expect([...header.classList]).toEqual(expect.arrayContaining(["sticky", "top-0"]))
  expect(header.contains(title)).toBe(true)
  expect(within(header).getByText("parsed")).toBeTruthy()
  fireEvent.click(close)
  expect(screen.queryByRole("complementary", { name: "文献详情侧栏" })).toBeNull()
  expect(window.document.activeElement).toBe(link)
  expect(link.hasAttribute("aria-current")).toBe(false)

  fireEvent.click(link)
  const backdrop = screen.getByRole("button", { name: "关闭文献详情背景" })
  expect(backdrop.classList.contains("xl:hidden")).toBe(true)
  fireEvent.click(backdrop)
  expect(screen.queryByRole("complementary", { name: "文献详情侧栏" })).toBeNull()
})

it.each([
  ["版本历史", "版本历史"],
  ["审核通过", "审核通过文献"],
  ["校对切片", "校对切片"],
])("closes the %s dialog on Escape before closing the document detail", async (button, name) => {
  asRole("kb_editor", "/review", reviewHandler())
  const link = await screen.findByRole("link", { name: document.title })
  fireEvent.click(link)
  const sidebar = screen.getByRole("complementary", { name: "文献详情侧栏" })
  fireEvent.click((await within(sidebar).findAllByRole("button", { name: button }))[0])
  const modal = await screen.findByRole("dialog", { name })

  fireEvent.keyDown(modal, { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("dialog", { name })).toBeNull())
  expect(screen.getByRole("complementary", { name: "文献详情侧栏" })).toBe(sidebar)

  fireEvent.keyDown(sidebar, { key: "Escape" })
  expect(screen.queryByRole("complementary", { name: "文献详情侧栏" })).toBeNull()
  expect(window.document.activeElement).toBe(link)
})

it("lets viewers inspect KaTeX, cross-page tables, figures, versions and review lists without writes", async () => {
  const { calls } = asRole("kb_viewer", "/review", reviewHandler())
  fireEvent.click(await screen.findByRole("link", { name: document.title }))
  await screen.findByText("p.3 · [25, 90, 490, 140]")
  expect(window.document.querySelector(".katex")).toBeTruthy()
  click("查看 LaTeX 源码")
  expect(screen.getByText("$$x^2 + y^2$$")).toBeTruthy()
  expect(screen.getByText("p.2, p.3")).toBeTruthy()
  expect(
    within(screen.getByRole("table", { name: "切片结构化表格" })).getByText("18.5 dB"),
  ).toBeTruthy()
  expect(screen.getByText("框图包含滤波器")).toBeTruthy()
  expect(calls.some((call) => call.path.endsWith("/figure-url"))).toBe(false)
  click("加载原文框图")
  const image = await screen.findByRole("img", { name: /原文框图/ })
  expect(image.getAttribute("src")).toBe(
    "/api/v1/storage/signed/kb%2Ffigures%2Freceiver.png?exp=9999999999&sig=test",
  )
  const opened = window.open
  window.open = () => null
  try {
    click("下载原文")
    const link = await screen.findByRole("link", { name: "打开原文链接" })
    expect(link.getAttribute("href")).toBe(
      "/api/v1/storage/signed/kb%2Fdocs%2Freceiver.pdf?exp=9999999999&sig=test",
    )
  } finally {
    window.open = opened
  }
  expect(storageUrl("https://oss.example.test/file.pdf?sig=1")).toBe(
    "https://oss.example.test/file.pdf?sig=1",
  )
  expect(() => storageUrl("//evil.test/file.pdf")).toThrow("存储服务返回了无效的链接")
  expect(() => storageUrl("/\\evil.test/file.pdf")).toThrow("存储服务返回了无效的链接")
  expect(() => storageUrl("javascript:alert(1)")).toThrow("存储服务返回了无效的链接")
  fireEvent.click(screen.getAllByRole("button", { name: "版本历史" })[0])
  await screen.findByText("初始抽取")
  click("关闭")
  absentButtons("触发解析", "审核通过", "驳回", "校对切片", "补算缺失向量")

  tab("三元组")
  await screen.findByText("ACHIEVES")
  expect(screen.getByRole("tabpanel", { name: "三元组" }).classList.contains("overflow-auto")).toBe(
    true,
  )
  absentButtons("补录三元组", "通过", "驳回", "编辑")
  tab("术语词典")
  await screen.findByText("SNR · Signal-to-Noise Ratio")
  absentButtons("新建术语", "编辑", "删除")
  tab("冲突裁决")
  await screen.findByText("receiver.snr")
  absentButtons("裁决", "裁决冲突")
  expect(calls.every((call) => call.method === "get")).toBe(true)
})

it.each(["kb_admin", "kb_editor", "kb_viewer"] as const)(
  "shows the redacted parse error with an admin-only diagnostic link for %s",
  async (role) => {
    const message = "向量服务返回 400，单批文本数超过上限"
    asRole(role, "/review?document=" + docId, ({ path }) => {
      if (path !== documentPath) return empty
      return {
        ...document,
        parse_status: "failed",
        provenance: { parse_error_message: message, parse_error: "BadRequestError" },
      }
    })

    const detail = within(await screen.findByRole("region", { name: "文献详情" }))
    const alert = within(await detail.findByRole("alert"))
    expect(alert.getByText(message)).toBeTruthy()
    expect(alert.queryByText("BadRequestError")).toBeNull()
    const linkName = { name: "前往模型与异常日志排查" }
    if (role === "kb_admin") {
      expect(alert.getByRole("link", linkName).getAttribute("href")).toBe("/admin/models")
    } else {
      expect(alert.queryByRole("link", linkName)).toBeNull()
    }
    absentButtons("补算缺失向量")
  },
)

it.each([
  {
    provenance: { parse_error_message: 400, parse_error: "BadRequestError" },
    message: "BadRequestError",
  },
  { provenance: { parse_error: { status: 400 } }, message: "解析失败，请查看异常堆栈" },
])(
  "falls back to $message when there is no readable parse error summary",
  async ({ provenance, message }) => {
    asRole("kb_viewer", "/review?document=" + docId, ({ path }) =>
      path === documentPath ? { ...document, parse_status: "failed", provenance } : empty,
    )

    const detail = within(await screen.findByRole("region", { name: "文献详情" }))
    expect(within(await detail.findByRole("alert")).getByText(message)).toBeTruthy()
  },
)

it("lets editors generate a missing chunk vector and refreshes the chunk and its version history", async () => {
  let chunk = { ...formula, has_embedding: false }
  const emptyChunk = { ...figure, content: " \n ", has_embedding: false }
  const versionsKey = ["kb", "versions", "chunk", chunkId, 1]
  const { calls, cache } = asRole("kb_editor", "/review?document=" + docId, ({ method, path }) => {
    if (path === documentPath) return document
    if (path === documentPath + "/chunks") return page(chunk, emptyChunk)
    if (method === "post" && path === chunkPath + "/reembed") {
      chunk = { ...chunk, has_embedding: true, embedding_model: "text-embedding-v4" }
      return chunk
    }
    return empty
  })
  cache.setQueryData(versionsKey, empty)

  const [chunkArticle, emptyArticle] = await screen.findAllByRole("article")
  const row = within(chunkArticle)
  const status = row.getByText("向量待生成")
  expect(status.textContent).toBe("向量待生成")
  expect(status.getAttribute("title")).toBeNull()
  expect(within(emptyArticle).queryByRole("button", { name: "重新生成向量" })).toBeNull()

  fireEvent.click(row.getByRole("button", { name: "重新生成向量" }))
  expect(row.getByRole<HTMLButtonElement>("button", { name: "生成中…" }).disabled).toBe(true)
  await row.findByText("向量就绪 · text-embedding-v4")
  expect(request(calls, "post", chunkPath + "/reembed")).toBeDefined()
  expect(row.queryByRole("button", { name: "重新生成向量" })).toBeNull()
  expect(cache.getQueryState(versionsKey)?.isInvalidated).toBe(true)
})

it("shows a pending chunk vector to viewers without the generate action", async () => {
  const { calls } = asRole("kb_viewer", "/review?document=" + docId, ({ path }) => {
    if (path === documentPath) return document
    if (path === documentPath + "/chunks") return page({ ...formula, has_embedding: false })
    return empty
  })

  await screen.findByText("向量待生成")
  expect(screen.queryByText(/向量待生成 · bge-m3/)).toBeNull()
  absentButtons("重新生成向量", "补算缺失向量")
  expect(calls.every((call) => call.method === "get")).toBe(true)
})

it.each([
  [2, 1, "已补算 2 个切片向量 · 已跳过 1 个空切片"],
  [0, 0, "当前没有缺失向量的切片"],
  [0, 1, "当前没有可补算向量的切片 · 已跳过 1 个空切片"],
] as const)(
  "reports %i generated vectors and %i empty chunks after re-embedding a document",
  async (embeddedCount, skippedEmptyCount, message) => {
    const { calls } = asRole("kb_editor", "/review?document=" + docId, ({ method, path }) => {
      if (path === documentPath) return document
      if (path === documentPath + "/chunks") return page(formula)
      if (method === "post" && path === documentPath + "/reembed") {
        return {
          document_id: docId,
          embedded_count: embeddedCount,
          skipped_empty_count: skippedEmptyCount,
          embedding_model: "text-embedding-v4",
        }
      }
      return empty
    })

    await screen.findByText("向量就绪 · bge-m3")
    click("补算缺失向量")
    const detail = within(screen.getByRole("region", { name: "文献详情" }))
    expect((await detail.findByRole("status")).textContent).toBe(message)
    expect(request(calls, "post", documentPath + "/reembed")).toBeDefined()
    await waitFor(() => {
      for (const path of [documentPath, documentPath + "/chunks"]) {
        expect(calls.filter((call) => call.path === path && call.method === "get")).toHaveLength(2)
      }
    })
  },
)

it("lets editors dispatch and review documents, correct formulas, approve triples, create terms and resolve conflicts", async () => {
  const { calls } = asRole("kb_editor", "/review?document=" + docId, reviewHandler())
  fireEvent.click(await screen.findByRole("button", { name: "触发解析" }))
  await screen.findByText("parse-345")
  expect(request(calls, "post", documentPath + "/parse")).toBeDefined()
  click("审核通过")
  await screen.findByRole("dialog", { name: "审核通过文献" })
  fill("变更原因", "已核对原文")
  click("确认审核")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "patch", documentPath + "/review")?.body).toEqual({
    review_status: "approved",
    change_reason: "已核对原文",
  })
  expect(
    within(screen.getByRole("region", { name: "文献详情" })).getByText("approved"),
  ).toBeTruthy()

  const formulaRow = (await screen.findAllByRole("button", { name: "校对切片" }))[0].closest(
    "article",
  )!
  fireEvent.click(within(formulaRow).getByRole("button", { name: "校对切片" }))
  await screen.findByRole("dialog", { name: "校对切片" })
  fill("LaTeX 源码", "\\[a^2 + b^2\\]")
  fill("变更原因", "校正变量")
  click("保存切片")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "patch", chunkPath)?.body).toMatchObject({
    latex_content: "\\[a^2 + b^2\\]",
    change_reason: "校正变量",
  })
  click("查看 LaTeX 源码")
  expect(screen.getByText("\\[a^2 + b^2\\]")).toBeTruthy()

  tab("三元组")
  fireEvent.click(await screen.findByRole("button", { name: "通过" }))
  await screen.findByText("age-22")
  expect(request(calls, "patch", triplePath)?.body).toMatchObject({ review_status: "approved" })

  tab("术语词典")
  await screen.findByText("SNR · Signal-to-Noise Ratio")
  click("新建术语")
  await screen.findByRole("dialog", { name: "新建术语" })
  fill("规范词", "均方根误差")
  fill("别名（每行一项）", "RMSE\nRoot Mean Square Error")
  click("保存术语")
  await screen.findByText("均方根误差")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(request(calls, "post", "kb/glossary")?.body).toMatchObject({
    canonical_name: "均方根误差",
    aliases: ["RMSE", "Root Mean Square Error"],
    category: "metric",
  })

  tab("冲突裁决")
  await screen.findByText("receiver.snr")
  click("裁决")
  await screen.findByRole("dialog", { name: "裁决冲突" })
  fill("裁决结果", "dismissed")
  fill("裁决备注", "工况不同")
  click("确认裁决")
  await screen.findByText("工况不同")
  expect(request(calls, "post", resolvePath)?.body).toEqual({
    resolution_status: "dismissed",
    resolution_note: "工况不同",
  })
  for (const path of [
    "kb/documents",
    documentPath,
    documentPath + "/chunks",
    "kb/triples",
    "kb/glossary",
    "kb/conflicts",
  ]) {
    expect(
      calls.filter((call) => call.path === path && call.method === "get").length,
    ).toBeGreaterThan(1)
  }
})
