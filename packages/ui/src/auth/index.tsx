import { createContext, useContext, useEffect, type ReactNode } from "react"
import { Navigate, Outlet, useLocation, useMatch } from "react-router"
import type { AuthClient, AuthUser } from "@workspace/api-client/auth"
import type { WorkspaceRole } from "@workspace/api-client/collab"

const AuthContext = createContext<AuthClient | null>(null)
export function AuthProvider({ client, children }: { client: AuthClient; children: ReactNode }) {
  return <AuthContext.Provider value={client}>{children}</AuthContext.Provider>
}
export function useAuthClient() {
  const client = useContext(AuthContext)
  if (!client) throw new Error("权限守卫需要 AuthProvider")
  return client
}

export function ProtectedRoute({
  children,
  loading = <p role="status">正在恢复会话…</p>,
}: {
  children?: ReactNode
  loading?: ReactNode
}) {
  const client = useAuthClient()
  const bootstrapped = client.store((state) => state.bootstrapped)
  const token = client.store((state) => state.accessToken)
  const mustChange = client.store((state) => state.mustChangePassword)
  const location = useLocation()
  const onChangePage = useMatch("/force-change-password")
  useEffect(() => {
    if (!bootstrapped) {
      // The client clears the session on failure, allowing the login redirect.
      void client.bootstrapAuthSession().catch(() => {})
    }
  }, [client, bootstrapped])
  if (!bootstrapped) return loading
  if (!token) return <Navigate replace to="/login" state={{ from: location }} />
  if (mustChange && !onChangePage) return <Navigate replace to="/force-change-password" />
  if (!mustChange && onChangePage) return <Navigate replace to="/" />
  return children ?? <Outlet />
}
type SysRole = AuthUser["sys_role"]
export function SysRoleGuard({
  allow,
  children,
}: {
  allow: readonly SysRole[]
  children?: ReactNode
}) {
  const role = useAuthClient().store((state) => state.user?.sys_role)
  return role && allow.includes(role) ? (
    (children ?? <Outlet />)
  ) : (
    <p role="alert">403 无访问权限</p>
  )
}

export function PermissionGate({
  allowSysRoles,
  allowWsRoles,
  hasEditLease,
  children,
  fallback = null,
}: {
  allowSysRoles?: readonly SysRole[]
  allowWsRoles?: readonly WorkspaceRole[]
  hasEditLease?: boolean
  children: ReactNode
  fallback?: ReactNode
}) {
  const store = useAuthClient().store
  const user = store((state) => state.user)
  const workspaceId = store((state) => state.currentWorkspaceId)
  const wsRole = user?.workspaces?.find((space) => space.id === workspaceId)?.ws_role
  const allowed =
    user &&
    (!allowSysRoles || allowSysRoles.includes(user.sys_role)) &&
    (!allowWsRoles || (wsRole && allowWsRoles.includes(wsRole))) &&
    hasEditLease !== false
  return allowed ? children : fallback
}
