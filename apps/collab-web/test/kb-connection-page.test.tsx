// @vitest-environment jsdom
import { expect, it } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import type { KbConnectionView, KbProbeResult } from "@workspace/api-client/collab"
import { click, fill, mount, session } from "../../../packages/ui/test/workbench-harness"
import { App } from "../src/App"

const path = "admin/kb-connection"
const env: KbConnectionView = {
  source: "env",
  base_url: "https://fallback.example",
  has_api_key: true,
  key_prefix: "kb_live_0123456789ab",
  enabled: true,
  timeout_seconds: 20,
  last_tested_at: null,
  last_test_ok: null,
  last_test_detail: null,
  last_test_latency_ms: null,
  probe_history: [],
}
const database: KbConnectionView = {
  ...env,
  source: "database",
  base_url: "https://kb.example",
  key_prefix: "kb_live_abcdef123456",
  timeout_seconds: 32,
}
const probe: KbProbeResult = {
  ok: true,
  detail: "KB retrieval endpoint is reachable",
  latency_ms: 42,
  status_code: 200,
  channel_status: { keyword: "ok", vector: "unconfigured" },
  caller_trace: "probe-1",
  trace_id: "106bb09068894f07a81cb5f31d2ec284",
}
const kbKey = "kb_live_abcdef123456_test_secret"
const testedAt = "2026-12-02T12:00:00Z"

it("saves a service key, shows probe details, preserves an omitted key, and clears the override", async () => {
  const admin = session("sys_admin")
  let state = env
  const { calls } = mount(
    <App />,
    "collab",
    "/" + path,
    (call) => {
      if (call.path === "auth/me") return admin.user
      if (call.path === path && call.method === "put") return (state = database)
      if (call.path === path && call.method === "delete") {
        state = env
        return null
      }
      if (call.path === path + "/test") {
        state = {
          ...state,
          last_tested_at: testedAt,
          last_test_ok: probe.ok,
          last_test_detail: probe.detail,
          last_test_latency_ms: probe.latency_ms,
          probe_history: [{ ...probe, tested_at: testedAt, id: "probe", temporary: false }],
        }
        return probe
      }
      return state
    },
    admin,
  )
  await screen.findByText("环境变量")
  const editor = within(screen.getByRole("region", { name: "连接设置" }))
  expect(editor.getByLabelText<HTMLInputElement>("KB 服务密钥").type).toBe("password")
  fill("KB Open API Base URL", database.base_url!)
  fill("KB 服务密钥", kbKey)
  fill("超时（秒）", "32")
  click("保存配置")
  await screen.findByText("管理中心配置")
  expect(editor.getByLabelText<HTMLInputElement>("KB 服务密钥").value).toBe("")
  expect(calls.find((call) => call.path === path && call.method === "put")?.body).toEqual({
    base_url: database.base_url,
    api_key: kbKey,
    enabled: true,
    timeout_seconds: 32,
  })

  click("测试连接")
  await editor.findByText("连接成功")
  expect(editor.getByText("42 ms")).toBeTruthy()
  expect(editor.getByText("向量 未配置")).toBeTruthy()
  expect(editor.getByText(probe.caller_trace)).toBeTruthy()
  expect(editor.getByText(probe.trace_id)).toBeTruthy()
  expect(calls.find((call) => call.path === path + "/test")?.body).toEqual({})
  await waitFor(() =>
    expect(editor.getByRole<HTMLButtonElement>("button", { name: "保存配置" }).disabled).toBe(
      false,
    ),
  )
  click("保存配置")
  await waitFor(() => expect(calls.filter((call) => call.method === "put")).toHaveLength(2))
  expect(calls.filter((call) => call.method === "put")[1]?.body).not.toHaveProperty("api_key")
  await waitFor(() =>
    expect(editor.getByRole<HTMLButtonElement>("button", { name: "重置表单" }).disabled).toBe(
      false,
    ),
  )
  fill("KB Open API Base URL", "https://unsaved.example")
  click("重置表单")
  expect(editor.getByLabelText<HTMLInputElement>("KB Open API Base URL").value).toBe(
    database.base_url,
  )
  click("清除配置")
  await screen.findByRole("dialog", { name: "清除知识库连接配置" })
  click("确认清除")
  await screen.findByText("环境变量")
  expect(calls.some((call) => call.path === path && call.method === "delete")).toBe(true)
  expect(editor.queryByRole("button", { name: "清除配置" })).toBeNull()
})

it("shows auditors the connection and probe history with read-only access", async () => {
  const auditor = session("auditor")
  const { calls } = mount(
    <App />,
    "collab",
    "/" + path,
    (call) =>
      call.path === "auth/me"
        ? auditor.user
        : {
            ...database,
            probe_history: [{ ...probe, id: "probe", tested_at: testedAt, temporary: true }],
          },
    auditor,
  )
  await screen.findByText("只读")
  expect(await screen.findByText(database.key_prefix!)).toBeTruthy()
  const history = within(screen.getByRole("region", { name: "探活历史" }))
  expect(history.getByText(probe.trace_id)).toBeTruthy()
  expect(history.getByText("临时测试")).toBeTruthy()
  expect(screen.queryByRole("region", { name: "连接设置" })).toBeNull()
  expect(calls.filter((call) => call.path.startsWith(path)).map((call) => call.method)).toEqual([
    "get",
  ])
})

it("denies the connection page and navigation to researchers", async () => {
  const researcher = session("researcher")
  const { calls } = mount(<App />, "collab", "/" + path, () => researcher.user, researcher)
  await screen.findByText("403 无访问权限")
  expect(screen.queryByRole("link", { name: "知识库连接" })).toBeNull()
  expect(calls.some((call) => call.path.startsWith(path))).toBe(false)
})
