// @vitest-environment jsdom
import { AxiosError, type InternalAxiosRequestConfig } from "axios"
import { expect, it, vi } from "vitest"
import { getHealth, type WorkspaceInfo } from "../src/collab"
import { createClient } from "../src/collab/client"
import { createAuthStore, setupApiClient, type Session } from "../src/auth"

const team: WorkspaceInfo = {
  id: "team",
  name: "项目组",
  owner_id: "u",
  ws_role: "ws_editor",
  ws_type: "team",
}
const personal: WorkspaceInfo = { ...team, id: "personal", ws_type: "personal" }
const session: Session = {
  access_token: "old",
  expires_in: 900,
  must_change_password: false,
  user: {
    id: "u",
    username: "test",
    display_name: "Test",
    sys_role: "researcher",
    status: "active",
    must_change_password: false,
  },
}
function unauthorized(config: InternalAxiosRequestConfig): never {
  throw new AxiosError("Unauthorized", undefined, config, undefined, {
    config,
    data: { code: "TOKEN_EXPIRED" },
    headers: {},
    status: 401,
    statusText: "Unauthorized",
  })
}
function success(config: InternalAxiosRequestConfig, data: unknown) {
  return { config, data, headers: {}, status: 200, statusText: "OK" }
}

it("keeps credentials in memory and reconciles workspace changes on /me", () => {
  localStorage.clear()
  sessionStorage.clear()
  const store = createAuthStore()
  const callback = vi.fn()
  const unsubscribe = store.onWorkspaceChange(callback)
  store
    .getState()
    .setSession({ ...session, user: { ...session.user, workspaces: [team, personal] } })
  expect(store.getState().currentWorkspaceId).toBe("personal")
  store.getState().setCurrentWorkspaceId("team")
  store.getState().setUser({ ...session.user, workspaces: [team, personal] })
  expect(store.getState().currentWorkspaceId).toBe("team")
  store.getState().setUser({ ...session.user, workspaces: [personal] })
  expect(callback.mock.calls).toEqual([
    ["personal", null],
    ["team", "personal"],
    ["personal", "team"],
  ])
  unsubscribe()
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0])
})

it("shares bootstrap with pre-stream refresh and reuses a sufficiently fresh token", async () => {
  const store = createAuthStore()
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) =>
    success(config, { ...session, access_token: "fresh" }),
  )
  const auth = setupApiClient(createClient({ adapter }), store)
  await Promise.all([
    auth.bootstrapAuthSession(),
    auth.bootstrapAuthSession(),
    auth.ensureFreshAccessToken(),
  ])
  expect(store.getState().bootstrapped).toBe(true)
  await auth.bootstrapAuthSession()
  expect(await auth.ensureFreshAccessToken()).toBe("fresh")
  expect(adapter).toHaveBeenCalledTimes(1)
  store.getState().setSession({ ...session, expires_in: 119 })
  expect(await auth.ensureFreshAccessToken()).toBe("fresh")
  expect(adapter).toHaveBeenCalledTimes(2)
})

it("replays five concurrent SDK failures with one refresh and their original workspaces", async () => {
  const store = createAuthStore()
  store
    .getState()
    .setSession({ ...session, user: { ...session.user, workspaces: [team, personal] } })
  let failed = 0
  let refreshes = 0
  const retried: string[] = []
  const client = createClient({
    adapter: async (config) => {
      expect(config.withCredentials).toBe(true)
      if (config.url === "/api/v1/auth/refresh") {
        refreshes++
        expect(config.method).toBe("post")
        await vi.waitFor(() => expect(failed).toBe(5))
        return success(config, { ...session, access_token: "new", must_change_password: true })
      }
      if (config.headers.get("Authorization") === "Bearer old") {
        failed++
        unauthorized(config)
      }
      expect(config.headers.get("Authorization")).toBe("Bearer new")
      retried.push(String(config.headers.get("X-Workspace-ID")))
      return success(config, { status: "ok" })
    },
  })
  setupApiClient(client, store)
  const responses = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      getHealth({
        client,
        throwOnError: true,
        headers: i === 0 ? { "x-workspace-id": "team" } : {},
      }),
    ),
  )
  expect(responses.map((response) => response.status)).toEqual(Array(5).fill(200))
  expect({ failed, refreshes }).toEqual({ failed: 5, refreshes: 1 })
  expect(retried.sort()).toEqual(["personal", "personal", "personal", "personal", "team"])
  expect(store.getState()).toMatchObject({
    accessToken: "new",
    mustChangePassword: true,
    currentWorkspaceId: "personal",
  })
})

it("clears a rejected session and finishes anonymous bootstrap only once", async () => {
  const store = createAuthStore()
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => unauthorized(config))
  const client = createClient({ adapter })
  const auth = setupApiClient(client, store)
  await auth.bootstrapAuthSession()
  await auth.bootstrapAuthSession()
  expect(adapter).toHaveBeenCalledTimes(1)
  store.getState().setSession(session)
  await expect(getHealth({ client })).rejects.toMatchObject({ response: { status: 401 } })
  expect(adapter).toHaveBeenCalledTimes(3)
  expect(store.getState()).toMatchObject({
    accessToken: null,
    user: null,
    expiresAt: null,
    currentWorkspaceId: null,
    bootstrapped: true,
  })
})

it.each(["login", "register-by-invite", "refresh"])("does not retry %s", async (path) => {
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => unauthorized(config))
  const client = createClient({ adapter })
  setupApiClient(client, createAuthStore())
  await expect(client.instance.post("/api/v1/auth/" + path)).rejects.toThrow("Unauthorized")
  expect(adapter).toHaveBeenCalledTimes(1)
})
