import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyRes", (upstream, _request, downstream) => {
            if (!upstream.headers["content-type"]?.startsWith("text/event-stream")) return
            upstream.once("close", () => {
              // A truncated upstream body does not end the downstream pipe.
              if (!upstream.complete) downstream.destroy()
            })
          })
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
})
