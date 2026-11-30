// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { ServiceApiKeyInfo } from "@workspace/api-client/kb"
import { zCreateServiceApiKeyRequest } from "@workspace/api-client/kb/zod"
import { click, fill } from "../../../packages/ui/test/workbench-harness"
import { mountKb } from "./phase4-harness"

const route = "/admin/service-keys"
const api = "/api/v1" + route
const date = "2026-11-30T09:00:00Z"
const existing: ServiceApiKeyInfo = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  name: "信号查询集成",
  key_prefix: "kb_live_existing",
  scopes: ["kb:retrieve", "kb:qa"],
  rate_limit_rpm: 120,
  allowed_ips: [],
  expires_at: null,
  revoked_at: null,
  last_used_at: date,
  created_by_id: null,
  created_at: date,
  updated_at: date,
}
const revoked: ServiceApiKeyInfo = {
  ...existing,
  id: "bbbbbbbb-0000-4000-8000-000000000001",
  name: "旧服务",
  key_prefix: "kb_live_revoked",
  revoked_at: date,
}
const expired: ServiceApiKeyInfo = {
  ...existing,
  id: "cccccccc-0000-4000-8000-000000000001",
  name: "过期服务",
  key_prefix: "kb_live_expired",
  expires_at: "2000-01-01T00:00:00Z",
}
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")

afterEach(() => {
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard)
  else Reflect.deleteProperty(navigator, "clipboard")
})

it.each(["kb_editor", "kb_viewer"] as const)(
  "blocks %s directly and in navigation without fetching keys",
  async (role) => {
    const { requests } = mountKb(route, role)
    await screen.findByText("403 无访问权限")
    const sidebar = within(screen.getByRole("navigation"))
    expect(sidebar.queryByRole("link", { name: "跨系统 Service API Key" })).toBeNull()
    expect(requests.filter(({ url }) => url.pathname.startsWith(api))).toHaveLength(0)
  },
)

it.each(["kb_admin", "kb_editor", "kb_viewer"] as const)(
  "shows the correct overview shortcuts for %s",
  async (role) => {
    mountKb("/", role)
    const shortcuts = within(await screen.findByRole("region", { name: "知识库快捷入口" }))
    expect(shortcuts.getByRole("link", { name: "混合检索与冲突测试" }).getAttribute("href")).toBe(
      "/retrieve",
    )
    expect(shortcuts.getByRole("link", { name: "Ragas 量化评测看板" }).getAttribute("href")).toBe(
      "/eval",
    )
    const keyLink = shortcuts.queryByRole("link", { name: "跨系统 Service API Key" })
    if (role === "kb_admin") expect(keyLink?.getAttribute("href")).toBe(route)
    else expect(keyLink).toBeNull()
  },
)

it("lists and filters keys, validates issue parameters, shows one-time receipts, and confirms rotate and revoke", async () => {
  const writeText = vi.fn(async (_value: string) => {})
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  const issuedId = "dddddddd-0000-4000-8000-000000000001"
  const issuedPath = api + "/" + issuedId
  const issuedSecret = "kb_test_issued_receipt"
  const rotatedSecret = "kb_test_rotated_receipt"
  let keys = [existing, revoked, expired]
  const { requests } = mountKb(route, "kb_admin", ({ url, method, body }) => {
    if (url.pathname === api && method === "get") {
      const items =
        url.searchParams.get("include_revoked") === "false"
          ? keys.filter((key) => !key.revoked_at)
          : keys
      return { items, total: items.length }
    }
    if (url.pathname === api && method === "post") {
      const fields = zCreateServiceApiKeyRequest.parse(body)
      const key = {
        ...existing,
        ...fields,
        id: issuedId,
        key_prefix: "kb_test_issued",
        last_used_at: null,
        expires_at: fields.expires_at ?? null,
      }
      keys = [key, ...keys]
      return { key, api_key: issuedSecret }
    }
    if (url.pathname === issuedPath + "/rotate" && method === "post") {
      keys = keys.map((key) =>
        key.id === issuedId ? { ...key, key_prefix: "kb_test_rotated" } : key,
      )
      return { key: keys[0], api_key: rotatedSecret }
    }
    if (url.pathname === issuedPath && method === "delete") {
      keys = keys.map((key) => (key.id === issuedId ? { ...key, revoked_at: date } : key))
      return {}
    }
  })
  const table = await screen.findByRole("table", { name: "服务密钥" })
  const firstList = requests.find(({ url, method }) => url.pathname === api && method === "get")!
  expect(Object.fromEntries(firstList.url.searchParams)).toEqual({
    include_revoked: "true",
    page: "1",
    page_size: "20",
  })
  const activeRow = within(within(table).getByRole("row", { name: /信号查询集成/ }))
  expect(activeRow.getByText("120 RPM")).toBeTruthy()
  expect(within(table).getByText("expired")).toBeTruthy()
  const revokedRow = within(within(table).getByRole("row", { name: /旧服务/ }))
  expect(revokedRow.getByRole<HTMLButtonElement>("button", { name: "轮换" }).disabled).toBe(true)
  expect(revokedRow.getByRole<HTMLButtonElement>("button", { name: "吊销" }).disabled).toBe(true)

  fireEvent.click(screen.getByRole("switch", { name: "显示已吊销" }))
  await screen.findByText(existing.name)
  expect(screen.queryByText(revoked.name)).toBeNull()
  expect(requests.some(({ url }) => url.searchParams.get("include_revoked") === "false")).toBe(true)
  fireEvent.click(screen.getByRole("switch", { name: "显示已吊销" }))
  await screen.findByText(revoked.name)
  click("签发服务密钥")
  fill("名称", " 新采集系统 ")
  for (const scope of ["kb:retrieve", "kb:qa", "kb:verify"]) {
    const checkbox = screen.getByRole<HTMLInputElement>("checkbox", { name: scope })
    expect(checkbox.checked).toBe(true)
    fireEvent.click(checkbox)
  }
  click("确认签发")
  await screen.findByText("请至少选择一个授权范围")
  fireEvent.click(screen.getByRole("checkbox", { name: "kb:retrieve" }))
  fireEvent.click(screen.getByRole("checkbox", { name: "kb:verify" }))
  fill("限流 (RPM)", "600")
  fill("IP 白名单（每行一个 IP 或 CIDR）", " 192.0.2.0/24 \n\n2001:db8::/32")
  fill("过期时间（本地时间）", "2000-01-01T10:30")
  click("确认签发")
  await screen.findByText("过期时间必须晚于当前时间")
  expect(requests.some(({ url, method }) => url.pathname === api && method === "post")).toBe(false)
  const future = "2099-12-31T09:30"
  fill("过期时间（本地时间）", future)
  click("确认签发")
  const issueRequest = await waitFor(() => {
    const issue = requests.find(({ url, method }) => url.pathname === api && method === "post")
    expect(issue).toBeTruthy()
    return issue
  })
  expect(issueRequest?.body).toEqual({
    name: "新采集系统",
    scopes: ["kb:retrieve", "kb:verify"],
    rate_limit_rpm: 600,
    allowed_ips: ["192.0.2.0/24", "2001:db8::/32"],
    expires_at: new Date(future).toISOString(),
  })
  const issuedDialog = within(await screen.findByRole("dialog", { name: "一次性明文凭证" }))
  expect(issuedDialog.getByText(issuedSecret).classList.contains("font-mono")).toBe(true)
  expect(issuedDialog.getByRole("alert").textContent).toContain("仅展示这一次")
  expect(issuedDialog.getByText("X-KB-API-Key: <api_key>")).toBeTruthy()
  click("复制密钥")
  await screen.findByRole("button", { name: "已复制" })
  expect(writeText).toHaveBeenCalledWith(issuedSecret)
  click("关闭")
  expect(screen.queryByText(issuedSecret)).toBeNull()

  const row = within(await screen.findByRole("row", { name: /新采集系统/ }))
  fireEvent.click(row.getByRole("button", { name: "轮换" }))
  await screen.findByRole("dialog", { name: "轮换服务密钥" })
  expect(requests.some(({ url }) => url.pathname === issuedPath + "/rotate")).toBe(false)
  click("确认轮换")
  expect(
    within(await screen.findByRole("dialog", { name: "一次性明文凭证" })).getByText(rotatedSecret),
  ).toBeTruthy()
  expect(requests.find(({ url }) => url.pathname === issuedPath + "/rotate")?.method).toBe("post")
  click("关闭")
  expect(screen.queryByText(rotatedSecret)).toBeNull()

  fireEvent.click(row.getByRole("button", { name: "吊销" }))
  await screen.findByRole("dialog", { name: "吊销服务密钥" })
  expect(requests.some(({ method }) => method === "delete")).toBe(false)
  click("确认吊销")
  await row.findByText("revoked")
  expect(requests.find(({ method }) => method === "delete")?.url.pathname).toBe(issuedPath)
  expect(row.getByRole<HTMLButtonElement>("button", { name: "轮换" }).disabled).toBe(true)
})
