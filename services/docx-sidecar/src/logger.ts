import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import pino, { type DestinationStream } from "pino"
import type { readConfig } from "./config"

export const serviceName = "docx-sidecar"

export function createLogger(
  config: Pick<ReturnType<typeof readConfig>, "env" | "logLevel" | "logDir">,
  stdout: DestinationStream = process.stdout,
) {
  const options = {
    level: config.logLevel,
    base: { service: serviceName },
    timestamp: pino.stdTimeFunctions.isoTime,
  }
  if (config.env === "prod") return pino(options, stdout)

  mkdirSync(config.logDir, { recursive: true })
  return pino(options, {
    write(line) {
      const { time, level, msg, method, path, status } = JSON.parse(line)
      const date = time.slice(0, 10)
      appendFileSync(join(config.logDir, `${serviceName}-${date}.jsonl`), line)
      const request = method ? ` ${method} ${path} ${status}` : ""
      stdout.write(`${time} ${pino.levels.labels[level]} ${serviceName} ${msg}${request}\n`)
    },
  })
}
