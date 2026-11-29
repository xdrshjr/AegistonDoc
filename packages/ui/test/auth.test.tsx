// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { MemoryRouter, Route, Routes, useLocation } from "react-router"
import { createAuthStore, type Session } from "@workspace/api-client/auth"
import { client as transport } from "@workspace/api-client/collab/client"
import { AuthProvider, PermissionGate, ProtectedRoute, SysRoleGuard } from "../src/auth"

afterEach(cleanup)
function harness() {
  const store = createAuthStore()
  const session: Session = {
    access_token: "t",
    expires_in: 900,
    must_change_password: true,
    user: {
      id: "u",
      display_name: "User",
      username: "user",
      status: "active",
      sys_role: "researcher",
      must_change_password: true,
      workspaces: [
        { id: "a", name: "A", owner_id: "u", ws_role: "ws_editor", ws_type: "personal" },
        { id: "b", name: "B", owner_id: "v", ws_role: "ws_viewer", ws_type: "team" },
      ],
    },
  }
  const client = {
    client: transport,
    store,
    bootstrapAuthSession: vi.fn(async () => {}),
    ensureFreshAccessToken: vi.fn(async () => "t"),
    dispose: vi.fn(),
  }
  return { store, session, client }
}
function Login() {
  const { state } = useLocation()
  return (
    <p>
      登录 {state.from.pathname}
      {state.from.search}
    </p>
  )
}
it("loads the session before redirecting and preserves the requested location", async () => {
  const { store, client } = harness()
  render(
    <MemoryRouter initialEntries={["/desk?q=a"]}>
      <AuthProvider client={client}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/desk" element={<ProtectedRoute>工作台</ProtectedRoute>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  )
  expect(screen.getByRole("status")).toBeTruthy()
  expect(client.bootstrapAuthSession).toHaveBeenCalledOnce()
  act(() => store.getState().clearSession())
  expect(await screen.findByText("登录 /desk?q=a")).toBeTruthy()
})
it("locks the route to password change and returns home when it completes", async () => {
  const { store, session, client } = harness()
  store.getState().setSession(session)
  render(
    <MemoryRouter initialEntries={["/desk"]}>
      <AuthProvider client={client}>
        <Routes>
          <Route element={<ProtectedRoute />}>
            <Route path="/desk" element="工作台" />
            <Route path="/force-change-password" element="修改密码" />
            <Route index element="首页" />
          </Route>
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  )
  expect(await screen.findByText("修改密码")).toBeTruthy()
  act(() => store.getState().setUser({ ...session.user, must_change_password: false }))
  expect(await screen.findByText("首页")).toBeTruthy()
  expect(client.bootstrapAuthSession).not.toHaveBeenCalled()
})
it("checks system role, selected workspace role and edit lease", () => {
  const { store, session, client } = harness()
  store.getState().setSession(session)
  function Guards({ lease }: { lease: boolean }) {
    return (
      <MemoryRouter>
        <AuthProvider client={client}>
          <SysRoleGuard allow={["sys_admin"]}>
            <span>管理</span>
          </SysRoleGuard>
          <PermissionGate
            allowSysRoles={["researcher"]}
            allowWsRoles={["ws_editor"]}
            hasEditLease={lease}
            fallback="只读"
          >
            编辑
          </PermissionGate>
        </AuthProvider>
      </MemoryRouter>
    )
  }
  const view = render(<Guards lease />)
  expect(screen.getByText("403 无访问权限")).toBeTruthy()
  expect(screen.getByText("编辑")).toBeTruthy()
  view.rerender(<Guards lease={false} />)
  expect(screen.queryByText("编辑")).toBeNull()
  view.rerender(<Guards lease />)
  act(() => store.getState().setCurrentWorkspaceId("b"))
  expect(screen.getByText("只读")).toBeTruthy()
  act(() => store.getState().setUser({ ...session.user, sys_role: "sys_admin" }))
  expect(screen.getByText("管理")).toBeTruthy()
})
