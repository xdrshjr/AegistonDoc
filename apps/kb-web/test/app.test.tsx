// @vitest-environment jsdom
import { expect, it } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { App } from "../src/App"
import {
  mount,
  session,
  failure,
  fill,
  click,
  tab,
  empty,
} from "../../../packages/ui/test/workbench-harness"
it("logs in a viewer and enforces the requested admin route guard", async () => {
  const viewer = session("kb_viewer"),
    { calls } = mount(<App />, "kb", "/admin/models", (c) => {
      if (c.path === "auth/refresh") return failure(401, "UNAUTHENTICATED")
      return c.path === "auth/login" ? viewer : viewer.user
    })
  await screen.findByLabelText("登录密码")
  fill("工号 / 用户名", "chen")
  fill("登录密码", "example")
  click("继续进入工作台")
  await screen.findByText("403 无访问权限")
  expect(calls.some((c) => c.path === "admin/model-slots")).toBe(false)
})
it("shows viewer capabilities and fetches service readiness", async () => {
  const viewer = session("kb_viewer")
  mount(
    <App />,
    "kb",
    "/",
    (c) => (c.path === "auth/me" ? viewer.user : { service: "kb", status: "ok", version: "2.0" }),
    viewer,
  )
  await screen.findByText("ok")
  expect(screen.getByText("只读访问")).toBeTruthy()
})
it("admits kb administrators to account management", async () => {
  const admin = session("kb_admin")
  mount(<App />, "kb", "/admin/users", (c) => (c.path === "auth/me" ? admin.user : empty), admin)
  const createMember = await screen.findByRole("button", { name: "新建成员" })
  const topbar = createMember.closest<HTMLElement>('[data-slot="workbench-topbar"]')!
  const views = within(topbar).getByRole("tablist")
  const accounts = within(views).getByRole("tab", { name: "成员账号", selected: true })
  const invites = within(views).getByRole("tab", { name: "邀请码", selected: false })
  const panel = screen.getByRole("tabpanel", { name: "成员账号" })
  expect(accounts.getAttribute("aria-controls")).toBe(panel.id)
  expect(within(panel).getByRole("textbox", { name: "搜索成员" })).toBeTruthy()
  expect(within(topbar).queryByRole("textbox", { name: "搜索成员" })).toBeNull()

  accounts.focus()
  fireEvent.keyDown(accounts, { key: "ArrowRight" })
  await waitFor(() => expect(document.activeElement).toBe(invites))
  fireEvent.click(invites)
  expect(within(views).getByRole("tab", { name: "邀请码", selected: true })).toBe(invites)
  expect(screen.getByRole("tabpanel", { name: "邀请码" })).toBeTruthy()
  expect(screen.queryByText("403 无访问权限")).toBeNull()
})
it("protects locked embeddings, preserves the key on unlock, and inspects PGroonga errors", async () => {
  const admin = session("kb_admin")
  let locked = true
  let batchSize = 10
  const baseUrl = "http://127.0.0.1:8000/v1"
  const slot = () => ({
    slot_key: "embedding",
    slot_type: "embedding",
    provider: "vllm",
    model_name: "bge-m3",
    base_url: baseUrl,
    has_api_key: true,
    extra_config: {
      dimensions: 1024,
      batch_size: batchSize,
      send_dimensions: false,
      locked,
      other: "keep",
    },
  })
  const { calls } = mount(
    <App />,
    "kb",
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path === "kb/embedding-space")
        return { embedding_model_counts: { "bge-m3": 5, "bge-base": 2 }, missing_count: 1 }
      if (c.path.endsWith("/test")) return { ok: true, latency_ms: 8, detail: "就绪" }
      if (c.method === "put") {
        locked = false
        batchSize = (c.body as { extra_config: { batch_size: number } }).extra_config.batch_size
        return slot()
      }
      if (c.path.endsWith("error-logs"))
        return {
          items: [
            {
              id: "error",
              service: "kb",
              level: "error",
              message: "解析失败",
              stack_trace: "Frame: parser",
              trace_id: "trace-kb",
              created_at: "2026-11-28",
            },
            {
              id: "error-without-trace",
              service: "kb-worker",
              level: "warning",
              message: "解析超时",
              trace_id: null,
              created_at: "2026-11-27",
            },
          ],
          total: 2,
        }
      return [slot()]
    },
    admin,
  )
  await screen.findByText("向量空间已锁死")
  await screen.findByText("已有向量切片 7 条 · bge-m3、bge-base")
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "删除" }).disabled).toBe(true)
  expect(screen.getByText("1024 维")).toBeTruthy()
  expect(screen.getByText("批大小 10")).toBeTruthy()
  expect(screen.getByText("不透传维度")).toBeTruthy()
  expect(screen.getByTitle(baseUrl).textContent).toBe(baseUrl)
  click("编辑")
  await screen.findByRole("dialog")
  expect(screen.getByLabelText<HTMLInputElement>("向量维度").readOnly).toBe(true)
  expect(screen.getByLabelText<HTMLSelectElement>("供应商").disabled).toBe(true)
  expect(screen.getByLabelText<HTMLInputElement>("服务地址 (base_url)").readOnly).toBe(true)
  const sendDimensions = screen.getByRole("switch", {
    name: "请求体透传 dimensions 参数",
  })
  expect(sendDimensions.getAttribute("aria-disabled")).toBe("true")
  fireEvent.click(sendDimensions)
  expect(sendDimensions.getAttribute("aria-checked")).toBe("false")
  const batch = screen.getByLabelText<HTMLInputElement>("单批文本数")
  expect(batch.readOnly).toBe(false)
  expect(batch.disabled).toBe(false)
  fill("单批文本数", "6")
  fireEvent.click(screen.getByRole("switch", { name: "锁死向量空间防误改" }))
  expect(screen.getByLabelText<HTMLSelectElement>("供应商").disabled).toBe(true)
  click("保存槽位")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  await screen.findByText("批大小 6")
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "删除" }).disabled).toBe(false)
  const write = calls.find((c) => c.method === "put")?.body
  expect(write).toMatchObject({
    provider: "vllm",
    base_url: baseUrl,
    extra_config: {
      dimensions: 1024,
      batch_size: 6,
      send_dimensions: false,
      locked: false,
      other: "keep",
    },
  })
  expect(write).not.toHaveProperty("api_key")
  click("编辑")
  await screen.findByRole("dialog")
  expect(screen.getByLabelText<HTMLSelectElement>("供应商").disabled).toBe(false)
  expect(screen.getByLabelText<HTMLSelectElement>("槽位类型").disabled).toBe(true)
  click("关闭")
  click("探活")
  await screen.findByText("8 ms · 就绪")
  tab("异常日志")
  fill("q", "解析")
  const errors = await screen.findByRole("table", { name: "异常日志" })
  const errorHeaders = within(errors).getAllByRole("columnheader")
  expect(errorHeaders.map((header) => header.textContent)).toEqual([
    "时间",
    "服务",
    "级别",
    "异常摘要",
    "Trace ID",
  ])
  expect(errorHeaders.every((header) => header.getAttribute("scope") === "col")).toBe(true)
  const [, ...errorRows] = within(errors).getAllByRole("row")
  expect(
    errorRows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["2026-11-28", "kb", "error", "解析失败", "trace-kb"],
    ["2026-11-27", "kb-worker", "warning", "解析超时", "—"],
  ])
  screen.getByRole("button", { name: /解析失败/ }).click()
  await screen.findByRole("dialog", { name: "堆栈现场" })
  expect(screen.getByText("Frame: parser")).toBeTruthy()
})

it("defaults new embedding slots to a locked 1024-dimensional space and guides provider setup", async () => {
  const admin = session("kb_admin")
  const { calls } = mount(
    <App />,
    "kb",
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path === "kb/embedding-space") return null
      if (c.method === "put") return c.body
      return []
    },
    admin,
  )
  click("新增槽位")
  click("embedding")
  const lock = () => screen.getByRole("switch", { name: "锁死向量空间防误改" })
  expect(lock().getAttribute("aria-checked")).toBe("true")
  expect(screen.getByLabelText<HTMLInputElement>("单批文本数").value).toBe("10")
  const dimensions = screen.getByLabelText<HTMLInputElement>("向量维度")
  expect(dimensions.value).toBe("1024")
  expect(dimensions.readOnly).toBe(true)
  expect(screen.queryByText(/其他标识不会自动生效/)).toBeNull()
  fill("槽位标识 (slot_key)", "embedding_backup")
  expect(screen.getByText(/其他标识不会自动生效/)).toBeTruthy()

  fireEvent.click(lock())
  fill("槽位类型", "chat")
  expect(screen.queryByLabelText("单批文本数")).toBeNull()
  fill("槽位类型", "embedding")
  expect(lock().getAttribute("aria-checked")).toBe("true")

  const address = screen.getByLabelText<HTMLInputElement>("服务地址 (base_url)")
  expect(address.placeholder).toContain("需包含 /v1")
  fill("供应商", "dashscope")
  expect(address.placeholder).toContain("https://dashscope.aliyuncs.com/compatible-mode/v1")
  const sendDimensions = screen.getByRole("switch", { name: "请求体透传 dimensions 参数" })
  expect(sendDimensions.getAttribute("aria-checked")).toBe("true")
  fill("模型名称", "text-embedding-v4")
  click("保存槽位")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(calls.find((c) => c.method === "put")).toMatchObject({
    path: "admin/model-slots/embedding_backup",
    body: {
      provider: "dashscope",
      slot_type: "embedding",
      extra_config: { dimensions: 1024, batch_size: 10, send_dimensions: true, locked: true },
    },
  })
})

it("probes slots independently when vector space statistics are unavailable", async () => {
  const admin = session("kb_admin")
  const { calls } = mount(
    <App />,
    "kb",
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path === "kb/embedding-space") return failure(503, "SERVICE_UNAVAILABLE")
      if (c.path.endsWith("/test")) {
        const { slot_key } = c.body as { slot_key: string }
        return slot_key === "embedding"
          ? { ok: true, latency_ms: 8, detail: "就绪" }
          : { ok: false, latency_ms: 12, detail: "上游服务不可用" }
      }
      return [
        { slot_key: "embedding", slot_type: "embedding", provider: "vllm", model_name: "bge-m3" },
        { slot_key: "reranker", slot_type: "rerank", provider: "vllm", model_name: "bge-reranker" },
      ]
    },
    admin,
  )
  const [embeddingProbe, rerankerProbe] = await screen.findAllByRole<HTMLButtonElement>("button", {
    name: "探活",
  })
  fireEvent.click(embeddingProbe!)
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "探活中…" }).disabled).toBe(true)
  expect(rerankerProbe!.disabled).toBe(false)
  fireEvent.click(rerankerProbe!)
  expect(screen.getAllByRole("button", { name: "探活中…" })).toHaveLength(2)
  await screen.findByText("8 ms · 就绪")
  await screen.findByText("12 ms · 上游服务不可用")
  expect(screen.getAllByRole("button", { name: "探活" })).toHaveLength(2)
  expect(calls.filter((c) => c.path.endsWith("/test")).map((c) => c.body)).toEqual([
    { slot_key: "embedding" },
    { slot_key: "reranker" },
  ])
})

it("shows the upstream model, failure status, and error summary in model audits", async () => {
  const admin = session("kb_admin")
  const summary = "batch size is invalid, it should not be larger than 10"
  mount(
    <App />,
    "kb",
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path === "kb/embedding-space") return null
      if (c.path.endsWith("audit-logs"))
        return {
          items: [
            {
              id: "audit",
              actor_type: "service",
              action: "model.request",
              resource_type: "slot",
              resource_id: "embedding",
              trace_id: "trace-embedding",
              created_at: "2026-11-30",
              details: { model_name: "text-embedding-v4", status: 400, error_summary: summary },
            },
            {
              id: "audit-without-details",
              actor_type: "user",
              action: "model.list",
              resource_type: null,
              resource_id: null,
              trace_id: null,
              created_at: "2026-11-29",
              details: {},
            },
          ],
          total: 2,
        }
      return []
    },
    admin,
  )
  tab("审计日志")
  const audits = await screen.findByRole("table", { name: "审计日志" })
  const auditHeaders = within(audits).getAllByRole("columnheader")
  expect(auditHeaders.map((header) => header.textContent)).toEqual([
    "时间",
    "主体",
    "动作",
    "资源",
    "模型",
    "状态",
    "计量与摘要",
    "Trace",
  ])
  expect(auditHeaders.every((header) => header.getAttribute("scope") === "col")).toBe(true)
  const [, ...auditRows] = within(audits).getAllByRole("row")
  expect(
    auditRows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ),
  ).toEqual([
    [
      "2026-11-30",
      "service",
      "model.request",
      "slot embedding",
      "text-embedding-v4",
      "400",
      summary,
      "trace-embedding",
    ],
    ["2026-11-29", "user", "model.list", "—", "—", "—", "—", "审计详情"],
  ])
  const status = within(audits).getByText("400")
  expect(status.querySelector<HTMLElement>('[data-slot="badge-dot"]')?.style.background).toBe(
    "var(--status-danger)",
  )
  expect(within(audits).getByTitle(summary).textContent).toBe(summary)
  click("trace-embedding")
  const dialog = await screen.findByRole("dialog", { name: "链路与审计详情" })
  expect(within(dialog).getByText(summary)).toBeTruthy()
})
