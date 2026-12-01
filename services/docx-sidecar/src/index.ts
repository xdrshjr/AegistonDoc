import { serve } from "@hono/node-server"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { loadEnvFile } from "node:process"
import { createApp } from "./app"
import { readConfig, workspaceRoot } from "./config"
import { createLocalStorage } from "./local-storage"
import { createLogger } from "./logger"
import { createOssStorage } from "./oss-storage"

const envFile = join(workspaceRoot, ".env")
if (existsSync(envFile)) loadEnvFile(envFile)
const config = readConfig()
const logger = createLogger(config)
const storage =
  config.storage.backend === "local"
    ? createLocalStorage(config.storage.root)
    : createOssStorage(config.storage)
const app = createApp({ secret: config.secret, storage, logger })

serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    logger.info({ host: info.address, port: info.port }, "Sidecar listening")
  },
)
