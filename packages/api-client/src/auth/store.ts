import { create } from "zustand"
import type { TokenResponseCollabRole, WorkspaceInfo } from "../collab"
import type { TokenResponseKbRole } from "../kb"

type TokenResponse = TokenResponseCollabRole | TokenResponseKbRole
export type AuthUser = TokenResponse["user"] & { workspaces?: WorkspaceInfo[] }
export type Session = Omit<TokenResponse, "user"> & { user: AuthUser }
type AuthState = {
  accessToken: string | null
  expiresAt: number | null
  user: AuthUser | null
  mustChangePassword: boolean
  currentWorkspaceId: string | null
  bootstrapped: boolean
  // Changes on explicit login/logout so outstanding requests cannot cross sessions.
  sessionVersion: number
  setSession: (session: Session) => void
  setUser: (user: AuthUser) => void
  setCurrentWorkspaceId: (id: string | null) => void
  clearSession: () => void
}

function userState(user: AuthUser, state: AuthState) {
  const sameUser = state.user?.id === user.id
  const spaces = user.workspaces ?? (sameUser ? state.user?.workspaces : undefined)
  const selected =
    spaces?.find((space) => space.id === state.currentWorkspaceId && sameUser) ??
    spaces?.find((space) => space.ws_type === "personal") ??
    spaces?.[0]
  return {
    user: spaces ? { ...user, workspaces: spaces } : user,
    currentWorkspaceId: selected?.id ?? (sameUser && !spaces ? state.currentWorkspaceId : null),
    mustChangePassword: user.must_change_password,
  }
}

export function sessionState(session: Session, state: AuthState) {
  return {
    ...userState(session.user, state),
    accessToken: session.access_token,
    expiresAt: Date.now() + session.expires_in * 1000,
    mustChangePassword: session.must_change_password,
    bootstrapped: true,
  }
}

export function createAuthStore() {
  const empty = {
    accessToken: null,
    expiresAt: null,
    user: null,
    mustChangePassword: false,
    currentWorkspaceId: null,
  }
  const store = create<AuthState>()((set) => ({
    ...empty,
    bootstrapped: false,
    sessionVersion: 0,
    setSession: (session) =>
      set((state) => ({
        ...sessionState(session, state),
        sessionVersion: state.sessionVersion + 1,
      })),
    setUser: (user) => set((state) => userState(user, state)),
    setCurrentWorkspaceId: (currentWorkspaceId) => set({ currentWorkspaceId }),
    clearSession: () =>
      set((state) => ({ ...empty, bootstrapped: true, sessionVersion: state.sessionVersion + 1 })),
  }))
  return Object.assign(store, {
    onWorkspaceChange(listener: (id: string | null, previous: string | null) => void) {
      return store.subscribe((state, previous) => {
        if (state.currentWorkspaceId !== previous.currentWorkspaceId)
          listener(state.currentWorkspaceId, previous.currentWorkspaceId)
      })
    },
  })
}
export const useAuthStore = createAuthStore()
export type AuthStore = typeof useAuthStore
