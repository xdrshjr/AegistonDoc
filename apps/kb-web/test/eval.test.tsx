// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type {
  EvalDatasetInfo,
  EvalItemInfo,
  EvalItemResult,
  EvalReportExport,
  EvalRunInfo,
} from "@workspace/api-client/kb"
import {
  zCreateEvalDatasetRequest,
  zCreateEvalItemRequest,
  zTriggerEvalRunRequest,
  zUpdateEvalDatasetRequest,
  zUpdateEvalItemRequest,
} from "@workspace/api-client/kb/zod"
import { click, fill, tab } from "../../../packages/ui/test/workbench-harness"
import {
  buildEvalMetricChartOption,
  buildEvalTrendChartOption,
} from "../src/components/eval-charts"
import { mountKb } from "./phase4-harness"

const api = "/api/v1/kb/eval"
const date = "2026-11-30T09:00:00Z"
const dataset: EvalDatasetInfo = {
  id: "11111111-0000-4000-8000-000000000001",
  name: "接收机评测",
  domain: "signal_processing",
  description: "接收机测量的黄金样本",
  item_count: 1,
  latest_run_id: null,
  latest_run_status: null,
  created_by_id: null,
  created_at: date,
  updated_at: date,
}
const item: EvalItemInfo = {
  id: "22222222-0000-4000-8000-000000000001",
  dataset_id: dataset.id,
  question: "接收机在室温下的信噪比是多少？",
  ground_truth: "室温信噪比为 18.5 dB。",
  expected_doc_ids: ["paper-a"],
  expected_metrics: { snr: { value: 18.5, unit: "dB" } },
  tags: ["DSP"],
  created_at: date,
}
const result: EvalItemResult = {
  item_id: item.id,
  question: item.question,
  answer: item.ground_truth,
  recall: 0.8,
  precision: 0.6,
  faithfulness: 0.9,
  citation_traceability: 0.75,
  latency_ms: 42,
  retrieved_doc_ids: ["paper-a"],
  matched_expected_doc_ids: ["paper-a"],
  citation_count: 4,
  traceable_citation_count: 3,
  conflict_count: 1,
  synthesized_by: "llm",
  tags: item.tags,
}
const run: EvalRunInfo = {
  id: "33333333-0000-4000-8000-000000000001",
  dataset_id: dataset.id,
  status: "succeeded",
  recall: 0.8,
  precision: 0.6,
  faithfulness: 0.9,
  citation_traceability: 0.75,
  p95_latency_ms: 42,
  item_results: [result],
  summary: { evaluator: "ragas" },
  triggered_by_id: null,
  created_at: date,
  started_at: date,
  finished_at: date,
}
const olderRun: EvalRunInfo = {
  ...run,
  id: "44444444-0000-4000-8000-000000000001",
  created_at: "2026-11-29T09:00:00Z",
  recall: 0.5,
  precision: 0.55,
  faithfulness: null,
  citation_traceability: 1,
  p95_latency_ms: 60,
}
const report: EvalReportExport = {
  run_id: run.id,
  dataset_id: dataset.id,
  dataset_name: dataset.name,
  generated_at: date,
  metrics: { recall: 0.8, precision: 0.6 },
  markdown: "# Knowledge Base Evaluation Report\n\nRecall 80%\n",
  run,
}
const page = <T,>(items: T[]) => ({ items, total: items.length })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  { dark: true, brand: "#27b4ad", foreground: "#ededf0", panel: "#18191e" },
  { dark: false, brand: "#149690", foreground: "#16171a", panel: "#ffffff" },
])("builds themed metric and trend options (dark=$dark)", ({ dark, brand, foreground, panel }) => {
  const metric = buildEvalMetricChartOption(run, dark)
  expect(metric.series[0].data.map((entry) => entry.value)).toEqual([80, 60, 90, 75])
  expect(metric.series[0].data[0].itemStyle.color).toBe(brand)
  expect(metric.xAxis).toMatchObject({ min: 0, max: 100, axisLabel: { formatter: "{value}%" } })
  expect(metric.yAxis.data).toEqual([
    "Recall",
    "Precision",
    "Faithfulness",
    "Citation Traceability",
  ])
  expect(metric.yAxis.axisLabel.color).toBe(foreground)
  expect(metric.tooltip.backgroundColor).toBe(panel)
  const trend = buildEvalTrendChartOption(
    [run, olderRun, { ...run, id: "running", status: "running" }],
    dark,
  )
  expect(trend.xAxis.data.map((label) => label.slice(0, 10))).toEqual(["2026-11-29", "2026-11-30"])
  expect(trend.series.map((series) => [series.yAxisIndex, series.data])).toEqual([
    [0, [50, 80]],
    [0, [55, 60]],
    [0, [null, 90]],
    [0, [100, 75]],
    [1, [60, 42]],
  ])
  expect(trend.yAxis[0]).toMatchObject({ min: 0, max: 100, axisLabel: { formatter: "{value}%" } })
  expect(trend.yAxis[1]).toMatchObject({
    position: "right",
    axisLabel: { formatter: "{value} ms" },
  })
  expect(trend.color[0]).toBe(brand)
  expect(trend.legend.textStyle.color).toBe(foreground)
  expect(buildEvalTrendChartOption([run], dark).xAxis.boundaryGap).toBe(true)
  expect(
    buildEvalTrendChartOption([], dark).series.every((series) => series.data.length === 0),
  ).toBe(true)
})

function readBlob(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

it("gives viewers metrics, history, golden items and Markdown/JSON reports with zero writes", async () => {
  const createObjectURL = vi.fn((_blob: Blob) => "blob:eval-report")
  const revokeObjectURL = vi.fn()
  const filenames: string[] = []
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    },
  )
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filenames.push(this.download)
  })
  const { requests } = mountKb("/eval", "kb_viewer", ({ url }) => {
    if (url.pathname === api + "/datasets") return page([dataset])
    if (url.pathname === api + "/runs") return page([run, olderRun])
    if (url.pathname === api + "/datasets/" + dataset.id + "/items") return page([item])
    if (url.pathname === api + "/runs/" + run.id + "/report") return report
  })
  await screen.findByText(dataset.description)
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "评测集" }).value).toBe(dataset.id)
  const table = await screen.findByRole("table", { name: "逐题评测明细" })
  expect(within(table).getByText(item.question)).toBeTruthy()
  expect(within(table).getByText("75.0% · 3/4")).toBeTruthy()
  expect(screen.getAllByText("42.00 ms")).toHaveLength(2)
  expect(screen.getAllByText("图表不可用，可查阅上方指标与下方明细。")).toHaveLength(2)
  fill("历史评测", olderRun.id)
  expect(screen.getByText("60.00 ms")).toBeTruthy()
  fill("历史评测", run.id)
  click("查看回答明细")
  expect(
    within(await screen.findByRole("dialog", { name: "回答明细" })).getByText(result.answer),
  ).toBeTruthy()
  click("关闭")
  click("预览 Markdown 报告")
  const preview = await screen.findByRole("dialog", { name: "Markdown 报告预览" })
  expect(preview.querySelector("pre")?.textContent).toBe(report.markdown)
  click("关闭")
  click("下载 Markdown")
  await waitFor(() => expect(filenames).toEqual(["eval-report-33333333.md"]))
  click("下载 JSON")
  await waitFor(() =>
    expect(filenames).toEqual(["eval-report-33333333.md", "eval-report-33333333.json"]),
  )
  const [[md], [json]] = createObjectURL.mock.calls
  expect(await readBlob(md)).toBe(report.markdown)
  expect(JSON.parse(await readBlob(json))).toEqual(report)
  await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(2))
  tab("黄金评测样本")
  const golden = await screen.findByRole("table", { name: "黄金评测样本" })
  expect(within(golden).getByText(item.ground_truth)).toBeTruthy()
  expect(within(golden).getByText("paper-a")).toBeTruthy()
  expect(within(golden).getByText(JSON.stringify(item.expected_metrics))).toBeTruthy()
  expect(
    requests.find(({ url }) => url.pathname.endsWith("/items"))?.url.searchParams.get("page_size"),
  ).toBe("20")
  expect(
    requests.find(({ url }) => url.pathname === api + "/runs")?.url.searchParams.get("dataset_id"),
  ).toBe(dataset.id)
  for (const name of ["管理评测集", "运行评测", "新建样本", "编辑", "删除"]) {
    expect(screen.queryByRole("button", { name })).toBeNull()
  }
  expect(
    requests.filter(({ url }) => url.pathname.endsWith("/report")).map(({ method }) => method),
  ).toEqual(["get", "get", "get"])
  expect(requests.every(({ method }) => method === "get")).toBe(true)
})

it("lets editors seed datasets, validate and manage golden items, and see a newly run evaluation", async () => {
  const seeded = { ...dataset, id: "55111111-0000-4000-8000-000000000001", name: "信号处理黄金集" }
  let custom = { ...dataset, item_count: 0 }
  let datasets: EvalDatasetInfo[] = []
  let items: EvalItemInfo[] = []
  let runs: EvalRunInfo[] = []
  const { requests } = mountKb("/eval", "kb_editor", ({ url, method, body }) => {
    if (url.pathname === api + "/datasets/seed-default" && method === "post") {
      datasets = [seeded]
      return seeded
    }
    if (url.pathname === api + "/datasets") {
      if (method === "get") return page(datasets)
      custom = { ...custom, ...zCreateEvalDatasetRequest.parse(body) }
      datasets = [custom, ...datasets]
      return custom
    }
    if (url.pathname === api + "/datasets/" + dataset.id) {
      if (method === "delete") {
        datasets = [seeded]
        return {}
      }
      custom = { ...custom, ...zUpdateEvalDatasetRequest.parse(body) }
      datasets = [custom, seeded]
      return custom
    }
    if (url.pathname === api + "/datasets/" + dataset.id + "/items") {
      if (method === "get") return page(items)
      items = [{ ...item, ...zCreateEvalItemRequest.parse(body) }]
      custom = { ...custom, item_count: 1 }
      datasets = [custom, seeded]
      return items[0]
    }
    if (url.pathname === api + "/items/" + item.id) {
      if (method === "delete") {
        items = []
        datasets = [{ ...custom, item_count: 0 }, seeded]
        return {}
      }
      items = [{ ...items[0], ...zUpdateEvalItemRequest.parse(body) }]
      return items[0]
    }
    if (url.pathname === api + "/datasets/" + dataset.id + "/runs") {
      runs = [{ ...run, item_results: [{ ...result, question: items[0].question }] }]
      return runs[0]
    }
    if (url.pathname === api + "/runs") return page(runs)
  })

  const manage = await screen.findByRole("button", { name: "管理评测集" })
  expect(manage.closest('[data-slot="workbench-topbar"]')).toBeTruthy()
  async function manageDataset(name: string) {
    fireEvent.click(manage)
    fireEvent.click(await screen.findByRole("menuitem", { name }))
  }

  await manageDataset("导入信号处理黄金集")
  await screen.findByRole("option", { name: seeded.name })
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "评测集" }).value).toBe(seeded.id)
  expect(
    requests.some(({ url, method }) => url.pathname.endsWith("/seed-default") && method === "post"),
  ).toBe(true)
  await manageDataset("新建评测集")
  fill("评测集名称", "自定义评测")
  fill("描述", "验证自定义参考数据")
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "评测集" }).value).toBe(dataset.id)
  await manageDataset("编辑评测集")
  fill("领域", "receiver")
  click("保存")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByText(/receiver ·/)).toBeTruthy()
  tab("黄金评测样本")
  click("新建样本")
  fill("问题", item.question)
  fill("参考答案", item.ground_truth)
  fill("预期指标（JSON 对象）", "[]")
  click("保存")
  await screen.findByText("预期指标必须是有效的 JSON 对象")
  expect(
    requests.some(({ url, method }) => url.pathname.endsWith("/items") && method === "post"),
  ).toBe(false)
  fill("预期指标（JSON 对象）", "{oops}")
  click("保存")
  await screen.findByText("预期指标必须是有效的 JSON 对象")
  fill("预期指标（JSON 对象）", JSON.stringify(item.expected_metrics))
  fill("预期文献 ID（换行或逗号分隔）", "paper-a, paper-b\npaper-c")
  fill("标签（换行或逗号分隔）", "DSP, 接收机\nDSP")
  click("保存")
  await screen.findByRole("table", { name: "黄金评测样本" })
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(
    requests.find(({ url, method }) => url.pathname.endsWith("/items") && method === "post")?.body,
  ).toEqual({
    question: item.question,
    ground_truth: item.ground_truth,
    expected_doc_ids: ["paper-a", "paper-b", "paper-c"],
    expected_metrics: item.expected_metrics,
    tags: ["DSP", "接收机"],
  })
  click("编辑")
  const newQuestion = "接收机的信噪比是多少？"
  fill("问题", newQuestion)
  click("保存")
  await screen.findByText(newQuestion)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  click("运行评测")
  fill("Top K", "12")
  click("Apache AGE")
  fireEvent.click(screen.getByRole("switch", { name: "仅已审核" }))
  click("开始评测")
  await screen.findByRole("table", { name: "逐题评测明细" })
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  const trigger = requests.find(
    ({ url, method }) =>
      url.pathname === api + "/datasets/" + dataset.id + "/runs" && method === "post",
  )
  expect(zTriggerEvalRunRequest.parse(trigger?.body)).toEqual({
    top_k: 12,
    channels: ["keyword", "vector"],
    approved_only: true,
    use_rerank: true,
    prefer_ragas: true,
  })
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "历史评测" }).value).toBe(run.id)
  expect(screen.getAllByText("80.0%")).toHaveLength(2)
  expect(
    within(screen.getByRole("table", { name: "逐题评测明细" })).getByText(newQuestion),
  ).toBeTruthy()
  tab("黄金评测样本")
  click("删除")
  click("确认删除")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.queryByText(newQuestion)).toBeNull()
  await manageDataset("删除评测集")
  click("确认删除")
  await waitFor(() => expect(screen.queryByRole("option", { name: "自定义评测" })).toBeNull())
  expect(
    requests.filter(({ method }) => method === "delete").map(({ url }) => url.pathname),
  ).toEqual([api + "/items/" + item.id, api + "/datasets/" + dataset.id])
})
