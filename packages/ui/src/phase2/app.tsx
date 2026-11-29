import { useEffect, useState } from "react"
import { Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from "react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { PermissionGate, ProtectedRoute, SysRoleGuard, useAuthClient } from "../auth"
import {
  SidebarLayout,
  Sidebar,
  SidebarHeader,
  SidebarInset,
  SidebarFooter,
  SidebarGroupLabel,
  SidebarNav,
  WorkbenchTopbar,
  AppBrandBadge,
} from "../components/sidebar"
import { Icons } from "../components/icons"
import { AvatarCircle, Keycap } from "../components/badge"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/dropdown-menu"
import { ThemeCycleButton, useTheme } from "../components/theme-provider"
import { LoginPage, ChangePage } from "./auth-pages"
import { Home, NewWorkspace } from "./workspaces"
import { UsersPage } from "./users"
import { ModelsPage } from "./models"
import {
  Action,
  DomainContext,
  Feedback,
  Modal,
  useAction,
  useDomain,
  useLogout,
  type Domain,
} from "./common"
function Shell() {
  const { domain, options, sdk, store } = useDomain(),
    user = store((s) => s.user),
    version = store((s) => s.sessionVersion),
    wsId = store((s) => s.currentWorkspaceId),
    cache = useQueryClient()
  const me = useQuery({
    queryKey: ["me", domain, user?.id, version],
    queryFn: async ({ signal }) => {
      const { data } = await sdk.getAuthMe({ ...options, signal })
      if (!signal.aborted && store.getState().sessionVersion === version)
        store.getState().setUser(data)
      return data
    },
  })
  useEffect(() => {
    if (domain === "collab")
      return store.onWorkspaceChange(() => {
        void cache.invalidateQueries()
      })
  }, [domain, store, cache])
  const [collapsed, collapse] = useState(false),
    [commands, command] = useState(false),
    [creating, create] = useState(false),
    location = useLocation(),
    navigate = useNavigate(),
    theme = useTheme(),
    logout = useLogout(),
    action = useAction()
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        command((v) => !v)
      }
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [])
  const spaces = user?.workspaces ?? [],
    space = spaces.find((w) => w.id === wsId),
    admin = user?.sys_role === (domain === "collab" ? "sys_admin" : "kb_admin")
  const routes = [
    {
      path: "/",
      label: domain === "collab" ? "协同工作台" : "知识库工作台",
      icon: domain === "collab" ? Icons.Doc : Icons.Graph,
    },
    ...(admin ? [{ path: "/admin/users", label: "成员账号与受控邀请码", icon: Icons.Users }] : []),
    ...(admin || user?.sys_role === "auditor"
      ? [{ path: "/admin/models", label: "ModelHub 路由与合规审计", icon: Icons.Cpu }]
      : []),
  ]
  const brand = (
    <>
      <AppBrandBadge>{domain === "collab" ? "C" : "K"}</AppBrandBadge>
      {!collapsed && (
        <span className="truncate font-medium">
          {domain === "collab" ? (space?.name ?? "协同空间") : "信号处理知识库"}
        </span>
      )}
    </>
  )
  return (
    <SidebarLayout>
      <Sidebar collapsed={collapsed}>
        <SidebarHeader>
          {domain === "collab" ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="切换工作空间"
                className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1 hover:bg-accent"
              >
                {brand}
                {!collapsed && <Icons.ChevronDown />}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {spaces.map((w) => (
                  <DropdownMenuItem
                    key={w.id}
                    onClick={() => store.getState().setCurrentWorkspaceId(w.id)}
                  >
                    {w.name}{" "}
                    <span className="font-mono text-muted-foreground">
                      {w.ws_type} · {w.ws_role}
                    </span>
                  </DropdownMenuItem>
                ))}
                <PermissionGate allowSysRoles={["sys_admin", "researcher"]}>
                  <DropdownMenuItem onClick={() => create(true)}>新建课题组空间</DropdownMenuItem>
                </PermissionGate>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <div className="flex items-center gap-2">{brand}</div>
          )}
        </SidebarHeader>
        <SidebarNav>
          {!collapsed && <SidebarGroupLabel>工作台</SidebarGroupLabel>}
          {routes.map((r) => (
            <NavLink
              end
              key={r.path}
              to={r.path}
              title={r.label}
              className="flex h-7 items-center gap-2 rounded-[6px] px-2 text-[12.5px] font-medium text-muted-foreground hover:bg-accent aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-foreground"
            >
              <r.icon />
              {!collapsed && r.label}
            </NavLink>
          ))}
        </SidebarNav>
        <SidebarFooter>
          <AvatarCircle text={user?.display_name.slice(0, 2) ?? ""} />
          {!collapsed && (
            <>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-medium">{user?.display_name}</div>
                <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                  @{user?.username} · {user?.sys_role}
                </div>
              </div>
              <ThemeCycleButton />
              <Action onClick={() => void action.run(logout)}>退出</Action>
            </>
          )}
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <WorkbenchTopbar>
          <div className="flex items-center gap-2">
            <Action
              aria-label={collapsed ? "展开侧栏" : "折叠侧栏"}
              onClick={() => collapse(!collapsed)}
            >
              <Icons.Sidebar />
            </Action>
            <span className="text-muted-foreground">
              {location.pathname === "/" ? "工作台" : "系统治理"}
            </span>
            <Icons.ChevronRight />
            <h1 className="font-medium">
              {routes.find((r) => r.path === location.pathname)?.label ?? "权限检查"}
            </h1>
          </div>
          <Action variant="surface" onClick={() => command(true)}>
            <Icons.Search />
            命令面板 <Keycap>⌘K</Keycap>
          </Action>
        </WorkbenchTopbar>
        <div className="min-h-0 flex-1 overflow-auto">
          <Feedback error={me.error ?? action.error} />
          <Outlet />
        </div>
      </SidebarInset>
      {creating && <NewWorkspace close={() => create(false)} />}
      {commands && (
        <Modal title="命令与快速跳转 (⌘K)" close={() => command(false)}>
          <div className="grid gap-1">
            {routes.map((r) => (
              <Action
                key={r.path}
                onClick={() => {
                  command(false)
                  void navigate(r.path)
                }}
              >
                <r.icon />
                {r.label}
              </Action>
            ))}
            {spaces.map((w) => (
              <Action
                key={w.id}
                onClick={() => {
                  store.getState().setCurrentWorkspaceId(w.id)
                  command(false)
                }}
              >
                {w.name} · {w.ws_role}
              </Action>
            ))}
            <Action
              onClick={() => {
                theme.setTheme(theme.dark ? "light" : "dark")
                command(false)
              }}
            >
              切换主题
            </Action>
            <Action onClick={() => void action.run(logout)}>退出</Action>
          </div>
        </Modal>
      )}
    </SidebarLayout>
  )
}
export function WorkbenchApp({ domain }: { domain: Domain }) {
  const { store } = useAuthClient()
  const cache = useQueryClient()
  useEffect(
    () =>
      store.subscribe((next, previous) => {
        if (previous.accessToken && !next.accessToken) cache.clear()
      }),
    [cache, store],
  )
  const admin = domain === "collab" ? "sys_admin" : "kb_admin"
  return (
    <DomainContext.Provider value={domain}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route element={<ProtectedRoute />}>
          <Route path="/force-change-password" element={<ChangePage />} />
          <Route element={<Shell />}>
            <Route index element={<Home />} />
            <Route element={<SysRoleGuard allow={[admin]} />}>
              <Route path="/admin/users" element={<UsersPage />} />
            </Route>
            <Route
              element={
                <SysRoleGuard
                  allow={domain === "collab" ? ["sys_admin", "auditor"] : ["kb_admin"]}
                />
              }
            >
              <Route path="/admin/models" element={<ModelsPage />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Route>
      </Routes>
    </DomainContext.Provider>
  )
}
