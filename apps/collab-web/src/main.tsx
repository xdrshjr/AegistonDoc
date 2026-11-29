import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { BrowserRouter } from "react-router"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { setupApiClient, createAuthStore } from "@workspace/api-client/auth"
import { client as collabClient } from "@workspace/api-client/collab/client"
import { AuthProvider } from "@workspace/ui/auth"
import { ThemeProvider } from "@workspace/ui/components/theme-provider"
import "@workspace/ui/globals.css"
import { App } from "./App"
const store = createAuthStore()
const auth = setupApiClient(collabClient, store)
const queryClient = new QueryClient()
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider app="collab">
      <AuthProvider client={auth}>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </AuthProvider>
    </ThemeProvider>
  </StrictMode>,
)
