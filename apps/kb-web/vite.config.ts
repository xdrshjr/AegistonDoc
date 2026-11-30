import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

function pdfAssets(): Plugin {
  const root = new URL(".", import.meta.resolve("pdfjs-dist/package.json"))
  const assets = new Map<string, string>()
  for (const directory of ["cmaps", "iccs", "standard_fonts", "wasm"]) {
    for (const file of readdirSync(new URL(directory + "/", root), { withFileTypes: true })) {
      if (!file.isFile()) continue
      const path = `pdfjs/${directory}/${file.name}`
      assets.set(path, fileURLToPath(new URL(`${directory}/${file.name}`, root)))
    }
  }
  return {
    name: "kb-pdf-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0]
        const file = path && assets.get(path.slice(1))
        if (!file) return next()
        const type = file.endsWith(".wasm")
          ? "application/wasm"
          : file.endsWith(".js")
            ? "text/javascript"
            : "application/octet-stream"
        response.setHeader("Content-Type", type)
        response.end(readFileSync(file))
      })
    },
    generateBundle() {
      for (const [fileName, file] of assets) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(file) })
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), pdfAssets()],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8001", changeOrigin: true },
    },
  },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
})
