// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { DataTableDetail } from "@workspace/api-client/collab"
import { App } from "../src/App"
import { click, fill, mount, session, tab } from "../../../packages/ui/test/workbench-harness"

const canvas = vi.hoisted(() => ({
  init: vi.fn(),
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
}))
vi.mock("../src/components/data-table-chart-runtime", () => ({
  init: (element: HTMLElement) => {
    canvas.init(element)
    return {
      setOption: canvas.setOption,
      resize: canvas.resize,
      dispose: canvas.dispose,
      getDataURL: canvas.getDataURL,
    }
  },
}))

const user = session("researcher")
const workspace = {
  id: "data-lab",
  name: "研究数据空间",
  ws_type: "team",
  owner_id: user.user.id,
}
const date = "2026-12-01T10:00:00Z"
const record: DataTableDetail = {
  id: "measurements",
  name: "波束测量",
  description: "实验组数据",
  workspace_id: workspace.id,
  created_by_id: user.user.id,
  created_at: date,
  updated_at: date,
  file_format: "csv",
  row_count: 3,
  columns_json: [
    {
      name: "组别",
      dtype: "String",
      numeric: false,
      null_count: 0,
      unique_count: 2,
      missing_rate: 0,
    },
    {
      name: "增益",
      dtype: "Float64",
      numeric: true,
      null_count: 1,
      unique_count: 2,
      missing_rate: 1 / 3,
    },
  ],
  summary_json: {
    null_count: 1,
    numeric: { 增益: { min: 2, max: 6, mean: 4, median: 4, std: 2.83 } },
  },
  preview_rows: [
    { 组别: "甲", 增益: 2 },
    { 组别: "乙", 增益: 6 },
    { 组别: "甲", 增益: null },
  ],
}
const cleaned: DataTableDetail = {
  ...record,
  row_count: 2,
  preview_rows: record.preview_rows.slice(0, 2),
}
const uploaded = { ...record, id: "uploaded", name: "二次测量" }

function page(role: "ws_editor" | "ws_viewer", path = "/analytics") {
  let entries = [record]
  return mount(
    <App />,
    "collab",
    path,
    (call) => {
      if (call.path === "auth/me")
        return { ...user.user, workspaces: [{ ...workspace, ws_role: role }] }
      if (call.path === "data-tables" && call.method === "post") {
        entries = [uploaded, ...entries]
        return uploaded
      }
      if (call.path === "data-tables") return entries
      if (call.path.endsWith("/clean")) {
        const body = call.body as { preview_only: boolean }
        if (!body.preview_only)
          entries = entries.map((item) => (item.id === record.id ? cleaned : item))
        return {
          before: { row_count: 3, null_count: 1 },
          after: { row_count: 2, null_count: 0 },
          columns: cleaned.columns_json,
          summary: { null_count: 0 },
          preview_rows: cleaned.preview_rows,
          table: body.preview_only ? null : cleaned,
        }
      }
      if (call.path.endsWith("/aggregate")) {
        const body = call.body as { chart_type: string }
        return {
          categories: ["甲", "乙"],
          series:
            body.chart_type === "scatter"
              ? [
                  {
                    name: "样本",
                    points: [
                      [2, 2],
                      [6, 6],
                    ],
                  },
                ]
              : [{ name: "样本", values: [2, 1] }],
          stats: { row_count: 3, matched_rows: 3, displayed_items: 2, truncated: false },
        }
      }
      if (call.path.startsWith("data-tables/")) {
        if (call.method === "delete") {
          entries = entries.filter((item) => item.id !== call.path.split("/")[1])
          return null
        }
        return entries.find((item) => item.id === call.path.split("/")[1])
      }
      return []
    },
    user,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("opens from home, uploads a file and confirms deletion", async () => {
  const { calls } = page("ws_editor", "/")
  const quickLinks = await screen.findByRole("region", { name: "快捷入口" })
  fireEvent.click(within(quickLinks).getByRole("link", { name: "数据分析" }))
  await screen.findByRole("heading", { name: "波束测量" })
  expect(screen.getByTestId("location").textContent).toBe("/analytics")
  click("上传表格")
  const dialog = await screen.findByRole("dialog", { name: "上传表格" })
  const file = new File(["x,y\n1,2"], "points.csv", { type: "text/csv" })
  const input = within(dialog).getByLabelText("数据文件")
  fireEvent.change(input, { target: { files: [file] } })
  fill("名称（可选）", uploaded.name)
  fireEvent.submit(input.closest("form")!)
  await screen.findByRole("heading", { name: uploaded.name })
  const request = calls.find(({ path, method }) => path === "data-tables" && method === "post")
  expect(request).toMatchObject({ workspace: workspace.id })
  const body = request?.body
  expect(body).toBeInstanceOf(FormData)
  if (!(body instanceof FormData)) throw new Error("Expected multipart upload")
  expect(body.get("file")).toBe(file)
  expect(body.get("name")).toBe(uploaded.name)
  click("删除数据表")
  const deleteDialog = await screen.findByRole("dialog", { name: "删除数据表" })
  expect(
    within(deleteDialog).getByText(`确定删除「${uploaded.name}」？此操作会移除该数据表及其文件。`),
  ).toBeTruthy()
  click("确认删除")
  await screen.findByRole("heading", { name: record.name })
  expect(
    calls.some(({ method, path }) => method === "delete" && path === "data-tables/uploaded"),
  ).toBe(true)
})

it("previews and saves a composable cleaning pipeline", async () => {
  const { calls } = page("ws_editor")
  await screen.findByRole("region", { name: "数据预览" })
  expect(screen.getByRole("checkbox", { name: "另存为新数据表" })).toBeTruthy()
  fill("清洗列", "增益")
  click("添加规则")
  fill("清洗操作", "deduplicate")
  click("添加规则")
  click("预览清洗效果")
  await screen.findByText(/行数 3 → 2.*空值 1 → 0/)
  expect(calls.find(({ path }) => path.endsWith("/clean"))?.body).toMatchObject({
    operations: [{ op: "drop_nulls", column: "增益" }, { op: "deduplicate" }],
    preview_only: true,
  })
  click("保存清洗结果")
  await screen.findByText("清洗结果已保存。")
  await screen.findByText("CSV · 2 行 · 2 列")
  expect(calls.filter(({ path }) => path.endsWith("/clean")).at(-1)?.body).toMatchObject({
    preview_only: false,
    save_as_new: false,
  })
})

it("renders ECharts aggregation, exports and preserves viewer permissions", async () => {
  const { calls } = page("ws_viewer")
  const writeText = vi.fn(async () => {})
  vi.stubGlobal("CanvasRenderingContext2D", class {})
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    {} as CanvasRenderingContext2D,
  )
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(720)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }))

  await screen.findByRole("region", { name: "数据预览" })
  for (const name of ["上传表格", "删除数据表", "保存清洗结果"])
    expect(screen.queryByRole("button", { name })).toBeNull()
  click("添加规则")
  click("预览清洗效果")
  await screen.findByText(/行数 3 → 2/)
  tab("图表看板")
  await screen.findByRole("img", { name: "柱状图预览" })
  await waitFor(() =>
    expect(canvas.setOption).toHaveBeenCalledWith(
      expect.objectContaining({
        series: [expect.objectContaining({ type: "bar", data: [2, 1] })],
      }),
    ),
  )
  fill("图表类型", "scatter")
  await screen.findByRole("img", { name: "散点图预览" })
  await waitFor(() =>
    expect(canvas.setOption).toHaveBeenLastCalledWith(
      expect.objectContaining({
        series: [
          expect.objectContaining({
            type: "scatter",
            data: [
              [2, 2],
              [6, 6],
            ],
          }),
        ],
      }),
    ),
  )
  expect(calls.filter(({ path }) => path.endsWith("/aggregate")).at(-1)?.body).toMatchObject({
    chart_type: "scatter",
    x_column: "增益",
    y_column: "增益",
  })
  click("导出 PNG")
  expect(canvas.getDataURL).toHaveBeenCalledWith({ type: "png", pixelRatio: 2 })
  expect(download).toHaveBeenCalled()
  click("复制 Markdown 摘要")
  await screen.findByText("已复制数据摘要")
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("| 样本 | 2 | 2 |"))
})

it("shows aggregate data when jsdom has no drawable canvas", async () => {
  page("ws_viewer")
  await screen.findByRole("region", { name: "数据预览" })
  tab("图表看板")
  await screen.findByText(/当前环境无法绘制图表/)
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "导出 PNG" }).disabled).toBe(true)
  expect(canvas.init).not.toHaveBeenCalled()
})
