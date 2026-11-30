import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach } from "vitest"
import { createAuthStore, setupApiClient } from "@workspace/api-client/auth"
import type { KbRole } from "@workspace/api-client/kb"
import { AuthProvider } from "@workspace/ui/auth"
import { ThemeProvider } from "@workspace/ui/components/theme-provider"
import { createClient } from "../../../packages/api-client/src/kb/client"
import { empty, session } from "../../../packages/ui/test/workbench-harness"
import { App } from "../src/App"

type ApiRequest = { method: string; url: URL; body: unknown }
const disposers: (() => void)[] = []

afterEach(() => {
  cleanup()
  disposers.splice(0).forEach((dispose) => dispose())
})

export function mountKb(
  path: string,
  role: KbRole,
  respond: (request: ApiRequest) => unknown = () => undefined,
) {
  const client = createClient()
  const store = createAuthStore()
  const auth = setupApiClient(client, store)
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const initial = session(role)
  const requests: ApiRequest[] = []
  store.getState().setSession(initial)
  client.setConfig({
    adapter: async (config) => {
      const request = {
        url: new URL(config.url!, "http://test"),
        method: config.method!,
        body: typeof config.data === "string" ? JSON.parse(config.data) : config.data,
      }
      requests.push(request)
      const data =
        request.url.pathname === "/api/v1/auth/me" ? initial.user : (respond(request) ?? empty)
      return { data, status: 200, statusText: "OK", headers: {}, config }
    },
  })
  disposers.push(() => {
    auth.dispose()
    cache.clear()
  })
  const view = render(
    <ThemeProvider app="kb">
      <QueryClientProvider client={cache}>
        <AuthProvider client={auth}>
          <MemoryRouter initialEntries={[path]}>
            <App />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>,
  )
  return { ...view, requests }
}
