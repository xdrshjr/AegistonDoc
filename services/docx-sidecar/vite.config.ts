import { defineConfig } from "vite"

export default defineConfig({
  build: {
    ssr: "src/index.ts",
  },
  ssr: {
    external: ["@docx-editor.dev/core"],
    noExternal: ["@workspace/api-client", "@workspace/docx-agent-bridge"],
  },
})
