import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach } from "vitest"
import { cleanup, render, fireEvent, screen } from "@testing-library/react"
import {
  createAuthStore,
  setupApiClient,
  type Session,
  type AuthUser,
} from "@workspace/api-client/auth"
import { createClient } from "../../api-client/src/collab/client"

import { ThemeProvider } from "../src/components/theme-provider"
import { AuthProvider } from "../src/auth"
export function session(role: AuthUser["sys_role"], mustChange = false): Session {
  return {
    access_token: "access",
    expires_in: 900,
    must_change_password: mustChange,
    user: {
      id: "user-id",
      username: "chen",
      display_name: "陈砚",
      status: "active",
      sys_role: role,
      must_change_password: mustChange,
    },
  }
}
export type Call = {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
  workspace: unknown
}
export type Handler = (call: Call) => unknown
export function failure(status: number, code: string): never {
  throw Object.assign(new Error(code), { response: { status, data: { code } }, isAxiosError: true })
}
function Location() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}</output>
}
const disposers: Array<() => void> = []
afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0)) dispose()
})
export function mount(
  app: ReactNode,
  domain: "collab" | "kb",
  path: string,
  handler: Handler,
  initial?: Session,
) {
  const client = createClient(),
    store = createAuthStore(),
    auth = setupApiClient(client, store),
    calls: Call[] = [],
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  client.setConfig({
    adapter: async (config) => {
      const url = new URL(config.url!, "http://test"),
        call = {
          method: config.method!,
          path: url.pathname.replace("/api/v1/", ""),
          query: Object.fromEntries(url.searchParams),
          body: typeof config.data === "string" ? JSON.parse(config.data) : config.data,
          workspace: config.headers.get("X-Workspace-ID"),
        }
      calls.push(call)
      const data = handler(call)
      return { status: 200, statusText: "OK", data, headers: {}, config }
    },
  })
  if (initial) store.getState().setSession(initial)
  disposers.push(() => {
    auth.dispose()
    cache.clear()
  })
  render(
    <ThemeProvider app={domain}>
      <QueryClientProvider client={cache}>
        <AuthProvider client={auth}>
          <MemoryRouter initialEntries={[path]}>
            {app}
            <Location />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>,
  )
  return { store, calls, cache }
}
export function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}
export function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }))
}
export function tab(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }))
}
export const empty = { items: [], total: 0 }
