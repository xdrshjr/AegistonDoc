import { Fragment, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import type { AuthUser } from "@workspace/api-client/auth"
import { Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from "react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { PermissionGate, ProtectedRoute, SysRoleGuard, useAuthClient } from "../auth"
import { Button } from "../components/button"
import {
  SidebarLayout,
  Sidebar,
  SidebarHeader,
  SidebarInset,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarNav,
  WorkbenchTopbar,
  TopbarSlotsContext,
  AppBrandBadge,
} from "../components/sidebar"
import { Icons, IconSlot } from "../components/icons"
import { AvatarCircle } from "../components/badge"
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

export type WorkbenchNavItem = {
  path: string
  label: string
  group?: "workspace" | "admin"
  icon: ComponentType<{ size?: number; className?: string }>
  allowSysRoles?: readonly AuthUser["sys_role"][]
}

export type WorkbenchExtraRoute = WorkbenchNavItem & { element: ReactNode; hidden?: boolean }

function isNarrowViewport() {
  return typeof window !== "undefined" && window.matchMedia?.("(max-width: 767px)").matches === true
}

function Shell({ extraRoutes }: { extraRoutes: readonly WorkbenchExtraRoute[] }) {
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
    [mobileOpen, setMobileOpen] = useState(false),
    [commands, command] = useState(false),
    [creating, create] = useState(false),
    [topbarLeading, setTopbarLeading] = useState<HTMLDivElement | null>(null),
    [topbarActions, setTopbarActions] = useState<HTMLDivElement | null>(null),
    topbarScrollRef = useRef<HTMLDivElement>(null),
    sidebarToggleRef = useRef<HTMLButtonElement>(null),
    location = useLocation(),
    navigate = useNavigate(),
    theme = useTheme(),
    logout = useLogout(),
    action = useAction()
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.isComposing) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        command((v) => !v)
      } else if (e.key === "Escape" && mobileOpen) {
        setMobileOpen(false)
        sidebarToggleRef.current?.focus()
      }
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [mobileOpen])

  useEffect(() => {
    if (topbarScrollRef.current) topbarScrollRef.current.scrollLeft = 0
  }, [location.pathname])

  function toggleSidebar() {
    if (isNarrowViewport()) {
      setMobileOpen((open) => !open)
    } else {
      collapse((value) => !value)
    }
  }

  function closeMobileSidebar() {
    if (!mobileOpen) return
    setMobileOpen(false)
    sidebarToggleRef.current?.focus()
  }

  const spaces = user?.workspaces ?? [],
    space = spaces.find((w) => w.id === wsId),
    admin = user?.sys_role === (domain === "collab" ? "sys_admin" : "kb_admin")
  const routes: WorkbenchNavItem[] = [
    {
      path: "/",
      label: domain === "collab" ? "工作台" : "知识库",
      icon: domain === "collab" ? Icons.Grid : Icons.Graph,
    },
    ...extraRoutes.filter(
      (r) => !r.hidden && (!r.allowSysRoles || (user && r.allowSysRoles.includes(user.sys_role))),
    ),
  ]
  if (admin)
    routes.push({
      path: "/admin/users",
      label: "成员管理",
      icon: Icons.Users,
      group: "admin",
    })
  if (admin || user?.sys_role === "auditor")
    routes.push({
      path: "/admin/models",
      label: "模型与审计",
      icon: Icons.Cpu,
      group: "admin",
    })
  const adminLabel = "系统管理"
  const groups = extraRoutes.length
    ? [
        { label: "工作台", items: routes.filter((r) => r.group !== "admin") },
        { label: adminLabel, items: routes.filter((r) => r.group === "admin") },
      ]
    : [{ label: "工作台", items: routes }]
  const NavGroup = extraRoutes.length ? SidebarGroup : Fragment
  const current =
    routes.find((r) => r.path === location.pathname) ??
    routes
      .filter((r) => r.path !== "/" && location.pathname.startsWith(`${r.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
  const breadcrumbGroup = current && current.group !== "admin" ? "工作台" : adminLabel
  const showLabels = !collapsed || mobileOpen
  const narrowViewport = isNarrowViewport()
  const brand = (
    <>
      <AppBrandBadge>{domain === "collab" ? "C" : "K"}</AppBrandBadge>
      {showLabels && (
        <span className="truncate text-[13px] leading-[20px] font-medium">
          {domain === "collab" ? (space?.name ?? "协同空间") : "信号处理知识库"}
        </span>
      )}
    </>
  )
  return (
    <SidebarLayout>
      {mobileOpen && (
        <button
          type="button"
          aria-label="关闭侧栏"
          className="fixed inset-0 z-30 bg-black/45 md:hidden"
          onClick={closeMobileSidebar}
        />
      )}
      <Sidebar collapsed={collapsed} mobileOpen={mobileOpen}>
        <SidebarHeader>
          {domain === "collab" ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="切换工作空间"
                className="flex min-w-0 items-center gap-2 rounded-[6px] px-1.5 py-1 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring/50"
              >
                {brand}
                {showLabels && <Icons.ChevronDown />}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {spaces.map((w) => (
                  <DropdownMenuItem
                    key={w.id}
                    onClick={() => {
                      store.getState().setCurrentWorkspaceId(w.id)
                      setMobileOpen(false)
                    }}
                  >
                    <span>{w.name}</span>
                    <span className="ml-auto font-mono text-[12px] leading-[18px] text-muted-foreground">
                      {w.ws_type} · {w.ws_role}
                    </span>
                  </DropdownMenuItem>
                ))}
                <PermissionGate allowSysRoles={["sys_admin", "researcher"]}>
                  <DropdownMenuItem
                    onClick={() => {
                      setMobileOpen(false)
                      create(true)
                    }}
                  >
                    新建空间
                  </DropdownMenuItem>
                </PermissionGate>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <div className="flex min-w-0 items-center gap-2 px-1">{brand}</div>
          )}
          {mobileOpen && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="收起导航"
              className="md:hidden"
              onClick={closeMobileSidebar}
            >
              <IconSlot>
                <Icons.Close />
              </IconSlot>
            </Button>
          )}
        </SidebarHeader>
        <Button
          type="button"
          variant="ghost"
          size={showLabels ? "sm" : "icon-sm"}
          aria-label="命令面板"
          aria-keyshortcuts="Meta+K Control+K"
          className={
            showLabels
              ? "mb-2 w-full justify-start gap-2 border-[var(--line-control)] bg-[var(--bg-panel)]"
              : "mb-2 self-center"
          }
          onClick={() => command(true)}
        >
          <IconSlot>
            <Icons.Search />
          </IconSlot>
          {showLabels && (
            <>
              <span className="truncate">搜索或跳转…</span>
              <kbd className="ml-auto rounded-[4px] border border-[var(--line-control)] bg-[var(--bg-subtle)] px-1 font-mono text-[12px] leading-[18px]">
                ⌘K
              </kbd>
            </>
          )}
        </Button>
        <SidebarNav>
          {groups
            .filter((g) => g.items.length)
            .map((g) => (
              <NavGroup key={g.label}>
                {showLabels && <SidebarGroupLabel>{g.label}</SidebarGroupLabel>}
                {g.items.map((r) => (
                  <NavLink
                    end={r.path === "/"}
                    key={r.path}
                    to={r.path}
                    title={r.label}
                    onClick={() => setMobileOpen(false)}
                    className="flex h-8 items-center gap-2 rounded-[6px] px-2 text-[13px] leading-[20px] font-medium text-sidebar-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring/50 aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-sidebar-accent-foreground"
                  >
                    <IconSlot>
                      <r.icon />
                    </IconSlot>
                    {showLabels && <span className="truncate">{r.label}</span>}
                  </NavLink>
                ))}
              </NavGroup>
            ))}
        </SidebarNav>
        <SidebarFooter>
          <AvatarCircle text={user?.display_name.slice(0, 2) ?? ""} />
          {showLabels && (
            <>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] leading-[20px] font-medium">
                  {user?.display_name}
                </div>
                <div className="truncate text-[12px] leading-[18px] text-muted-foreground">
                  @{user?.username} · <span className="font-mono">{user?.sys_role}</span>
                </div>
              </div>
              <ThemeCycleButton />
              <Action onClick={() => void action.run(logout)}>退出</Action>
            </>
          )}
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <WorkbenchTopbar className="gap-2 max-md:px-2">
          <Button
            ref={sidebarToggleRef}
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={
              narrowViewport
                ? mobileOpen
                  ? "收起侧栏"
                  : "打开侧栏"
                : collapsed
                  ? "展开侧栏"
                  : "折叠侧栏"
            }
            aria-expanded={narrowViewport ? mobileOpen : !collapsed}
            onClick={toggleSidebar}
          >
            <IconSlot>
              <Icons.Sidebar />
            </IconSlot>
          </Button>
          {!mobileOpen && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="命令面板"
              aria-keyshortcuts="Meta+K Control+K"
              className="md:hidden"
              onClick={() => command(true)}
            >
              <IconSlot>
                <Icons.Search />
              </IconSlot>
            </Button>
          )}
          <div
            ref={topbarScrollRef}
            className="h-full min-w-0 flex-1 overflow-x-auto [scrollbar-width:thin]"
          >
            <div className="group flex h-full w-max min-w-full items-center gap-3 whitespace-nowrap">
              <div className="flex h-full items-center gap-2">
                {current?.label !== breadcrumbGroup && (
                  <span
                    data-slot="topbar-breadcrumb"
                    className="inline-flex items-center gap-2 text-muted-foreground group-has-[[data-slot=topbar-content]]:hidden"
                  >
                    {breadcrumbGroup}
                    <Icons.ChevronRight />
                  </span>
                )}
                <h1 className="font-medium text-foreground">{current?.label ?? "加载中…"}</h1>
                <div ref={setTopbarLeading} className="h-full empty:hidden" />
              </div>
              <div ref={setTopbarActions} className="ml-auto empty:hidden" />
            </div>
          </div>
        </WorkbenchTopbar>
        <div className="min-h-0 flex-1 overflow-auto">
          <Feedback error={me.error ?? action.error} onRetry={() => void me.refetch()} />
          <TopbarSlotsContext.Provider value={{ leading: topbarLeading, actions: topbarActions }}>
            <Outlet />
          </TopbarSlotsContext.Provider>
        </div>
      </SidebarInset>
      {creating && <NewWorkspace close={() => create(false)} />}
      {commands && (
        <Modal
          title="快速跳转 (⌘K)"
          description="选择目标页面、切换工作空间或执行常用操作。"
          close={() => command(false)}
        >
          <div className="grid gap-1">
            {routes.map((r) => (
              <Action
                key={r.path}
                size="sm"
                className="justify-start"
                onClick={() => {
                  command(false)
                  closeMobileSidebar()
                  void navigate(r.path)
                }}
              >
                <IconSlot>
                  <r.icon />
                </IconSlot>
                {r.label}
              </Action>
            ))}
            {spaces.map((w) => (
              <Action
                key={w.id}
                size="sm"
                className="justify-start"
                onClick={() => {
                  store.getState().setCurrentWorkspaceId(w.id)
                  command(false)
                }}
              >
                {w.name} · <span className="font-mono">{w.ws_role}</span>
              </Action>
            ))}
            <Action
              size="sm"
              className="justify-start"
              onClick={() => {
                theme.setTheme(theme.dark ? "light" : "dark")
                command(false)
              }}
            >
              切换主题
            </Action>
            <Action size="sm" className="justify-start" onClick={() => void action.run(logout)}>
              退出
            </Action>
          </div>
        </Modal>
      )}
    </SidebarLayout>
  )
}

export function WorkbenchApp({
  domain,
  extraRoutes = [],
  homeExtra,
}: {
  domain: Domain
  extraRoutes?: readonly WorkbenchExtraRoute[]
  homeExtra?: ReactNode
}) {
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
          <Route element={<Shell extraRoutes={extraRoutes} />}>
            <Route
              index
              element={
                <>
                  <Home />
                  {homeExtra}
                </>
              }
            />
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
            {extraRoutes.map(({ path, element, allowSysRoles }) => (
              <Route
                key={path}
                path={path}
                element={
                  allowSysRoles ? (
                    <SysRoleGuard allow={allowSysRoles}>{element}</SysRoleGuard>
                  ) : (
                    element
                  )
                }
              />
            ))}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Route>
      </Routes>
    </DomainContext.Provider>
  )
}
