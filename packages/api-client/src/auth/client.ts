import axios, { type InternalAxiosRequestConfig } from "axios"
import type { Client } from "../collab/client"
import { useAuthStore, sessionState, type Session } from "./store"

const refreshPath = "/api/v1/auth/refresh"
const excluded = [refreshPath, "/api/v1/auth/login", "/api/v1/auth/register-by-invite"]
type AuthRequest = InternalAxiosRequestConfig & { retried?: boolean; sessionVersion?: number }

export function setupApiClient(client: Client, store = useAuthStore) {
  client.setConfig({ withCredentials: true, throwOnError: true })
  const http = client.instance
  let refreshPromise: Promise<string> | undefined
  function refresh() {
    if (!refreshPromise) {
      const version = store.getState().sessionVersion
      refreshPromise = client
        .post<{ 200: Session }, unknown, true>({ url: refreshPath, throwOnError: true })
        .then(({ data }) => {
          const state = store.getState()
          if (state.sessionVersion !== version) throw new Error("会话已变更")
          if (state.user && state.user.id !== data.user.id) throw new Error("会话用户已变更")
          store.setState(sessionState(data, state))
          return data.access_token
        })
        .catch((error: unknown) => {
          if (store.getState().sessionVersion === version) store.getState().clearSession()
          throw error
        })
        .finally(() => {
          refreshPromise = undefined
        })
    }
    return refreshPromise
  }
  const requestId = http.interceptors.request.use((config: AuthRequest) => {
    const { accessToken, currentWorkspaceId, sessionVersion } = store.getState()
    if (config.retried && config.sessionVersion !== sessionVersion) throw new Error("会话已变更")
    config.sessionVersion = sessionVersion
    if (accessToken) config.headers.set("Authorization", `Bearer ${accessToken}`)
    if (currentWorkspaceId && !config.headers.has("X-Workspace-ID"))
      config.headers.set("X-Workspace-ID", currentWorkspaceId)
    return config
  })
  const responseId = http.interceptors.response.use(undefined, async (error: unknown) => {
    if (!axios.isAxiosError(error) || error.response?.status !== 401 || !error.config) throw error
    const config: AuthRequest = error.config
    const path = new URL(http.getUri(config), "http://localhost").pathname.replace(/\/$/, "")
    if (config.retried || excluded.some((endpoint) => path.endsWith(endpoint))) throw error
    const state = store.getState()
    if (config.sessionVersion !== state.sessionVersion) throw error
    config.retried = true
    // A later 401 for the previous token can arrive after the refresh completed.
    if (!state.accessToken || config.headers.get("Authorization") === `Bearer ${state.accessToken}`)
      await refresh()
    return http.request(config)
  })
  return {
    client,
    store,
    async bootstrapAuthSession() {
      if (store.getState().bootstrapped) return
      try {
        await refresh()
      } catch (error) {
        if (!axios.isAxiosError(error) || error.response?.status !== 401) throw error
      }
    },
    async ensureFreshAccessToken(minTtlMs = 120_000) {
      const { accessToken, expiresAt } = store.getState()
      if (accessToken && expiresAt !== null && expiresAt - Date.now() >= minTtlMs)
        return accessToken
      return refresh()
    },
    dispose() {
      http.interceptors.request.eject(requestId)
      http.interceptors.response.eject(responseId)
    },
  }
}
export type AuthClient = ReturnType<typeof setupApiClient>
