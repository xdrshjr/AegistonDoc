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
  type Handler,
} from "../../../packages/ui/test/workbench-harness"
const researcher = session("researcher"),
  admin = session("sys_admin")
const personal = {
  id: "personal",
  name: "个人空间",
  ws_type: "personal",
  ws_role: "ws_owner",
  owner_id: "user-id",
}
const team = {
  id: "team",
  name: "毫米波阵列",
  ws_type: "team",
  ws_role: "ws_viewer",
  owner_id: "other-id",
}
function app(path: string, handler: Handler, initial?: typeof admin) {
  return mount(<App />, "collab", path, handler, initial)
}
it("links to article editing, literature, and analytics in the home shortcuts and sidebar", async () => {
  app(
    "/",
    (c) => (c.path === "auth/me" ? { ...researcher.user, workspaces: [personal] } : empty),
    researcher,
  )
  const shortcuts = within(await screen.findByRole("region", { name: "快捷入口" }))
  expect(shortcuts.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
    "/workbench",
    "/library",
    "/analytics",
  ])
  expect(shortcuts.getByRole("link", { name: "文章编纂" })).toBeTruthy()
  const sidebar = within(screen.getByRole("complementary"))
  expect(
    sidebar.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]),
  ).toEqual([
    ["工作台", "/"],
    ["文章编纂", "/workbench"],
    ["文献中心", "/library"],
    ["数据分析", "/analytics"],
  ])
  expect(screen.getByRole("heading", { level: 1, name: "工作台" })).toBeTruthy()
})
it("redirects legacy dataset links to analytics and shows guidance for an empty workspace", async () => {
  app(
    "/datasets",
    (c) => {
      if (c.path === "auth/me") return { ...researcher.user, workspaces: [personal] }
      return c.path === "data-tables" ? [] : empty
    },
    researcher,
  )
  const list = await screen.findByRole("complementary", { name: "数据表列表" })
  expect(screen.getByTestId("location").textContent).toBe("/analytics")
  expect(within(list).getByRole("heading", { name: "数据表" })).toBeTruthy()
  await within(list).findByText("当前空间没有数据表，可上传 CSV、XLSX 等表格文件进行清洗与出图")
  const details = screen.getByRole("region", { name: "数据表详情" })
  expect(within(details).getByText("选择工作空间中的数据表开始清洗分析与出图")).toBeTruthy()
})
it("restores a cookie session when refreshing the login page", async () => {
  const { calls } = app("/login", (c) =>
    c.path === "auth/refresh" ? researcher : { ...researcher.user, workspaces: [personal] },
  )
  await screen.findByText("允许写入")
  expect(screen.getByTestId("location").textContent).toBe("/")
  expect(calls[0]?.path).toBe("auth/refresh")
})
it("redirects guests, explains rate limits and invalid credentials, then logs in", async () => {
  let attempts = 0
  const { calls } = app("/admin/users", (c) => {
    if (c.path === "auth/refresh") return failure(401, "UNAUTHENTICATED")
    if (c.path === "auth/login") {
      attempts++
      if (attempts === 1) return failure(429, "LOGIN_RATE_LIMITED")
      if (attempts === 2) return failure(401, "INVALID_CREDENTIALS")
      return admin
    }
    return c.path === "auth/me" ? { ...admin.user, workspaces: [] } : empty
  })
  await screen.findByLabelText("工号 / 用户名")
  expect(screen.getByTestId("location").textContent).toBe("/login")
  fill("工号 / 用户名", "chen")
  fill("登录密码", "secret")
  click("继续进入工作台")
  await screen.findByText(/15 分钟冷却保护/)
  click("继续进入工作台")
  await screen.findByText(/工号或密码错误/)
  click("继续进入工作台")
  await screen.findByText("正常启用成员", { exact: false })
  expect(screen.getByTestId("location").textContent).toBe("/admin/users")
  expect(calls.find((c) => c.path === "auth/login")?.body).toEqual({
    username: "chen",
    password: "secret",
  })
})
it("validates invite registration and reports an invalid invitation", async () => {
  let attempts = 0
  const { calls } = app("/login", (c) => {
    if (c.path === "auth/refresh") return failure(401, "NO_COOKIE")
    if (c.path === "auth/register-by-invite")
      return ++attempts === 1 ? failure(403, "INVALID_INVITE") : researcher
    return { ...researcher.user, workspaces: [personal] }
  })
  await screen.findByRole("tab", { name: "邀请码激活" })
  tab("邀请码激活")
  fill("受控邀请码", "invite")
  fill("工号", "chen")
  fill("姓名", "陈砚")
  fill("部门（可选）", "实验室")
  fill("自设登录强密码", "short")
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "激活账号" }).disabled).toBe(true)
  fill("自设登录强密码", "SecurePass2026")
  click("激活账号")
  await screen.findByText(/INVALID_INVITE/)
  click("激活账号")
  await screen.findByText("允许写入")
  expect(calls.find((c) => c.path === "auth/register-by-invite")?.body).toMatchObject({
    invite_code: "invite",
    department: "实验室",
  })
})
it("forces password change, hydrates memberships and switches the RLS request header", async () => {
  const { store, calls } = app(
    "/",
    (c) =>
      c.path === "auth/change-password"
        ? researcher
        : c.path === "auth/me"
          ? { ...researcher.user, workspaces: [personal, team] }
          : [],
    session("researcher", true),
  )
  await screen.findByText("设置个人登录密码")
  expect(calls).toHaveLength(0)
  fill("一次性初始密码", "OldPass2026")
  fill("新密码", "NewSecure2026")
  click("确认更新并进入工作台")
  await screen.findByText("允许写入")
  expect(store.getState().currentWorkspaceId).toBe("personal")
  click("切换工作空间")
  fireEvent.click(await screen.findByRole("menuitem", { name: /毫米波阵列/ }))
  await screen.findByText("只读访问")
  await waitFor(() =>
    expect(calls.some((c) => c.path === "workspaces/team/members" && c.workspace === "team")).toBe(
      true,
    ),
  )
  expect(store.getState().currentWorkspaceId).toBe("team")
  await waitFor(() =>
    expect(calls.some((c) => c.path === "auth/me" && c.workspace === "team")).toBe(true),
  )
  expect(screen.queryByText("添加成员")).toBeNull()
  expect(calls.find((c) => c.path === "auth/change-password")?.body).toEqual({
    old_password: "OldPass2026",
    new_password: "NewSecure2026",
  })
})
it("opens the command panel from the sidebar and with Ctrl+K", async () => {
  app("/", (c) => (c.path === "auth/me" ? admin.user : empty), admin)
  const sidebar = within(screen.getByRole("complementary"))
  const command = sidebar.getByRole("button", { name: "命令面板" })
  expect(sidebar.getByRole("link", { name: "工作台" })).toBeTruthy()
  expect(screen.getByRole("heading", { level: 1, name: "工作台" })).toBeTruthy()
  expect(within(command).getByText("搜索或跳转…")).toBeTruthy()
  expect(within(command).getByText("⌘K")).toBeTruthy()

  fireEvent.click(command)
  await screen.findByRole("dialog", { name: "快速跳转 (⌘K)" })
  click("关闭")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  click("折叠侧栏")
  expect(within(command).queryByText("⌘K")).toBeNull()
  expect(sidebar.getByRole("button", { name: "命令面板" })).toBe(command)
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  await screen.findByRole("dialog", { name: "快速跳转 (⌘K)" })
})

it("guards administrator accounts from researchers", async () => {
  app("/admin/users", () => researcher.user, researcher)
  await screen.findByText("403 无访问权限")
  expect(screen.queryByText("新建成员")).toBeNull()
})
it("creates accounts and presents single and bulk password receipts", async () => {
  const receipt = {
    user: { ...researcher.user, id: "new", username: "newuser" },
    initial_password: "FirstSecret2026",
  }
  const { calls } = app(
    "/admin/users",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.path.endsWith("import-csv"))
        return [
          receipt,
          {
            user: { ...receipt.user, id: "two", username: "second" },
            initial_password: "SecondSecret2026",
          },
        ]
      return c.method === "post" ? receipt : empty
    },
    admin,
  )
  click("新建成员")
  await screen.findByRole("dialog")
  fill("工号", "newuser")
  fill("姓名", "新成员")
  click("创建账号")
  await screen.findByText("FirstSecret2026")
  expect(screen.getByRole("dialog", { name: "一次性初始密码回执" })).toBeTruthy()
  click("关闭")
  click("批量导入")
  await screen.findByRole("dialog", { name: "批量导入" })
  await screen.findByLabelText("CSV 文件")
  const file = new File(
    ["username,display_name,department,sys_role\r\nnewuser,新成员,研究部,researcher"],
    "members.csv",
    { type: "text/csv" },
  )
  const input = screen.getByLabelText<HTMLInputElement>("CSV 文件")
  fireEvent.change(input, { target: { files: [file] } })
  click("导入成员")
  const bulk = await screen.findByRole("dialog", { name: "批量导入密码回执清单" })
  expect(within(bulk).getByText("SecondSecret2026")).toBeTruthy()
  expect(calls.find((c) => c.path.endsWith("import-csv"))?.body).toBeInstanceOf(FormData)
})
const slot = {
  slot_key: "agent_main",
  slot_type: "chat",
  provider: "vllm",
  model_name: "research-chat",
  enabled: true,
  has_api_key: false,
}
it("creates a global chat model without role presets", async () => {
  let saved = false
  const { calls } = app(
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.method === "put") {
        saved = true
        return { ...slot, slot_key: "global" }
      }
      return saved ? [{ ...slot, slot_key: "global" }] : []
    },
    admin,
  )
  await screen.findByText("暂无记录")
  expect(screen.getByText(/配置一个模型即可全局生效/)).toBeTruthy()
  click("新增槽位")
  const dialog = within(screen.getByRole("dialog"))
  expect(dialog.getByLabelText<HTMLInputElement>("槽位标识 (slot_key)").value).toBe("global")
  for (const preset of ["agent_main", "agent_reviewer", "chat_fast"]) {
    expect(dialog.queryByRole("button", { name: preset })).toBeNull()
  }
  fill("模型名称", "research-chat")
  fill("供应商", "vllm")
  fill("API 密钥（可选）", "test-key")
  click("保存槽位")
  await screen.findByText("research-chat")
  expect(calls.find((c) => c.method === "put")).toMatchObject({
    path: "admin/model-slots/global",
    body: { model_name: "research-chat", api_key: "test-key", slot_type: "chat" },
  })
})
it.each(["chat", "vl"])("edits, probes, and deletes a legacy %s slot by its key", async (type) => {
  let slots = [{ ...slot, slot_type: type }]
  const { calls } = app(
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return admin.user
      if (c.method === "put") {
        const updated = { ...slot, slot_type: type, model_name: "updated-chat" }
        slots = [updated]
        return updated
      }
      if (c.path.endsWith("/test")) return { ok: true, detail: "连接成功", latency_ms: 42 }
      if (c.method === "delete") {
        slots = []
        return null
      }
      return slots
    },
    admin,
  )
  await screen.findByText("agent_main")
  click("编辑")
  const key = screen.getByLabelText<HTMLInputElement>("槽位标识 (slot_key)")
  expect(key.value).toBe("agent_main")
  expect(key.readOnly).toBe(true)
  fill("模型名称", "updated-chat")
  click("保存槽位")
  await screen.findByText("updated-chat")
  click("探活")
  await screen.findByText("42 ms · 连接成功")
  click("删除")
  click("确认删除")
  await screen.findByText("暂无记录")
  expect(calls.find((c) => c.method === "put")).toMatchObject({
    path: "admin/model-slots/agent_main",
    body: { model_name: "updated-chat", slot_type: type },
  })
  expect(calls.find((c) => c.path.endsWith("/test"))?.body).toEqual({ slot_key: "agent_main" })
  expect(calls.find((c) => c.method === "delete")?.path).toBe("admin/model-slots/agent_main")
})
it("exposes read-only slots and trace details to auditors", async () => {
  const auditor = session("auditor")
  app(
    "/admin/models",
    (c) => {
      if (c.path === "auth/me") return auditor.user
      if (c.path.endsWith("audit-logs"))
        return {
          items: [
            {
              id: "audit",
              created_at: "2026-11-28",
              actor_type: "user",
              action: "model.test",
              resource_type: "slot",
              trace_id: "trace-a",
              details: { total_tokens: 77 },
            },
            {
              id: "audit-complete",
              created_at: "2026-11-27",
              actor_type: "service",
              action: "model.request",
              resource_type: "slot",
              resource_id: "agent_main",
              details: {
                model_name: "research-chat",
                status: 200,
                prompt_tokens: 20,
                completion_tokens: 0,
                total_tokens: 20,
                latency_ms: 8,
              },
            },
          ],
          total: 2,
        }
      if (c.path.endsWith("error-logs"))
        return {
          items: [
            {
              id: "error",
              created_at: "2026-11-28",
              service: "collab",
              level: "error",
              message: "模型调用失败",
              trace_id: "trace-b",
              stack_trace: "Frame: model",
            },
            {
              id: "error-without-trace",
              created_at: "2026-11-27",
              service: "worker",
              level: "warning",
              message: "模型调用超时",
            },
          ],
          total: 2,
        }
      return [slot]
    },
    auditor,
  )
  await screen.findByText("agent_main")
  await screen.findByText("只读")
  for (const name of ["新增槽位", "编辑", "探活", "删除"])
    expect(screen.queryByRole("button", { name })).toBeNull()
  tab("审计日志")
  const audits = await screen.findByRole("table", { name: "审计日志" })
  expect(
    within(audits)
      .getAllByRole("columnheader")
      .map((header) => header.textContent),
  ).toEqual(["时间", "主体", "动作", "资源", "模型", "状态", "计量与摘要", "Trace"])
  const [, ...auditRows] = within(audits).getAllByRole("row")
  expect(
    auditRows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["2026-11-28", "user", "model.test", "slot", "—", "—", "total_tokens 77", "trace-a"],
    [
      "2026-11-27",
      "service",
      "model.request",
      "slot agent_main",
      "research-chat",
      "200",
      "prompt_tokens 20 · completion_tokens 0 · total_tokens 20 · latency_ms 8",
      "审计详情",
    ],
  ])
  click("trace-a")
  const auditDialog = await screen.findByRole("dialog", { name: "链路与审计详情" })
  expect(within(auditDialog).getByText(/"total_tokens": 77/)).toBeTruthy()
  click("关闭")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  tab("异常日志")
  const errors = await screen.findByRole("table", { name: "异常日志" })
  expect(
    within(errors)
      .getAllByRole("columnheader")
      .map((header) => header.textContent),
  ).toEqual(["时间", "服务", "级别", "异常摘要", "Trace ID"])
  const [, ...errorRows] = within(errors).getAllByRole("row")
  expect(
    errorRows.map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["2026-11-28", "collab", "error", "模型调用失败", "trace-b"],
    ["2026-11-27", "worker", "warning", "模型调用超时", "—"],
  ])
  within(errors).getByRole("button", { name: "模型调用失败" }).click()
  const errorDialog = await screen.findByRole("dialog", { name: "堆栈现场" })
  expect(within(errorDialog).getByText("Frame: model")).toBeTruthy()
})

it("keeps the owner and reports duplicate team membership", async () => {
  const member = "12345678-1234-4123-8123-123456789abc"
  const ownerSpace = { ...team, ws_role: "ws_owner" }
  const { calls } = app(
    "/",
    (c) => {
      if (c.path === "auth/me") return { ...researcher.user, workspaces: [ownerSpace] }
      if (c.method === "delete") return failure(409, "LAST_OWNER")
      if (c.method === "post") return failure(409, "ALREADY_MEMBER")
      return [{ user_id: member, ws_role: "ws_owner" }]
    },
    researcher,
  )
  await screen.findByText(member)
  click("移除")
  await screen.findByText(/LAST_OWNER/)
  click("添加成员")
  fill("成员 UUID", member)
  click("确认添加")
  await screen.findByText(/ALREADY_MEMBER/)
  expect(calls.find((c) => c.method === "post")).toMatchObject({
    workspace: "team",
    body: { user_id: member, ws_role: "ws_viewer" },
  })
})
it("issues a workspace invitation with a UTC expiry and revokes it", async () => {
  const id = "12345678-1234-4123-8123-123456789abc"
  let issued = false,
    revoked = false
  const invite = () => ({
    code: "INV-36",
    id: "invite",
    preset_role: "researcher",
    target_workspace_id: id,
    target_ws_role: "ws_viewer",
    used_count: 0,
    max_uses: 2,
    revoked_at: revoked ? "2026-01-01T00:00:00Z" : null,
  })
  const { calls } = app(
    "/admin/users",
    (c) => {
      if (c.path === "auth/me")
        return { ...admin.user, workspaces: [{ ...team, id, ws_role: "ws_owner" }] }
      if (c.method === "post") {
        issued = true
        return invite()
      }
      if (c.method === "delete") {
        revoked = true
        return null
      }
      return c.path.endsWith("invite-codes") && issued ? { items: [invite()], total: 1 } : empty
    },
    admin,
  )
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "切换工作空间" }).textContent).toContain(team.name),
  )
  click("签发邀请码")
  fill("目标课题组", id)
  fill("使用上限", "2")
  fill("到期时间（可选）", "2030-01-01T12:34")
  click("确认签发")
  await screen.findByText("INV-36")
  expect(calls.find((c) => c.method === "post")?.body).toMatchObject({
    max_uses: 2,
    target_workspace_id: id,
    target_ws_role: "ws_viewer",
    expires_at: new Date("2030-01-01T12:34").toISOString(),
  })
  click("吊销")
  await screen.findByText("已吊销")
})
it("uses a modified shortcut, limits commands by role and clears cached data on logout", async () => {
  const { store, cache, calls } = app(
    "/",
    (c) => (c.path === "auth/me" ? { ...researcher.user, workspaces: [personal] } : null),
    researcher,
  )
  await screen.findByText("允许写入")
  fireEvent.keyDown(window, { key: "k" })
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  const commands = await screen.findByRole("dialog")
  expect(within(commands).queryByRole("button", { name: "成员管理" })).toBeNull()
  fireEvent.click(within(commands).getByRole("button", { name: "退出" }))
  await screen.findByLabelText("登录密码")
  expect(calls.some((c) => c.path === "auth/logout")).toBe(true)
  expect(store.getState().accessToken).toBeNull()
  expect(cache.getQueryCache().getAll()).toHaveLength(0)
})
