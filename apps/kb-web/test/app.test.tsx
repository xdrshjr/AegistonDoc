// @vitest-environment jsdom
import { expect, it } from "vitest"
import { screen, waitFor } from "@testing-library/react"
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
  await screen.findByRole("button", { name: "新建成员" })
  expect(screen.queryByText("403 无访问权限")).toBeNull()
})
it("protects locked embeddings, preserves the key on unlock, and inspects PGroonga errors", async () => {
  const admin = session("kb_admin")
  let locked = true
  const slot = () => ({
    slot_key: "embedding",
    slot_type: "embedding",
    provider: "vllm",
    model_name: "bge-m3",
    has_api_key: true,
    extra_config: { dimensions: 1024, locked, other: "keep" },
  })
  const { calls } = mount(
    <App />,
    "kb",
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path.endsWith("/test")) return { ok: true, latency_ms: 8, detail: "就绪" }
      if (c.method === "put") {
        locked = false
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
          ],
          total: 1,
        }
      return [slot()]
    },
    admin,
  )
  await screen.findByText("向量空间已锁死")
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "删除" }).disabled).toBe(true)
  expect(screen.getByText("1024 维")).toBeTruthy()
  click("编辑")
  await screen.findByRole("dialog")
  expect(screen.getByLabelText<HTMLInputElement>("向量维度").readOnly).toBe(true)
  screen.getByRole("switch", { name: "锁死向量空间防误改" }).click()
  click("保存槽位")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "删除" }).disabled).toBe(false)
  const write = calls.find((c) => c.method === "put")?.body
  expect(write).toMatchObject({ extra_config: { dimensions: 1024, locked: false, other: "keep" } })
  expect(write).not.toHaveProperty("api_key")
  click("探活")
  await screen.findByText("8 ms · 就绪")
  tab("异常堆栈 (PGroonga)")
  fill("q", "解析")
  await screen.findByText("解析失败")
  screen.getByRole("button", { name: /解析失败/ }).click()
  await screen.findByRole("dialog", { name: "堆栈现场" })
  expect(screen.getByText("Frame: parser")).toBeTruthy()
})
