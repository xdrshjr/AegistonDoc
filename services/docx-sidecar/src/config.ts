import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { z } from "zod"

export const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url))
export const developmentSecret = "dev-only-change-me-internal-sidecar-secret"

const logLevels = {
  TRACE: "trace",
  DEBUG: "debug",
  INFO: "info",
  WARN: "warn",
  WARNING: "warn",
  ERROR: "error",
  FATAL: "fatal",
  CRITICAL: "fatal",
} as const

const environmentSchema = z.object({
  APP_ENV: z.enum(["dev", "prod"]).default("dev"),
  LOG_LEVEL: z
    .string()
    .toUpperCase()
    .pipe(z.enum(Object.keys(logLevels) as (keyof typeof logLevels)[]))
    .transform((level) => logLevels[level])
    .default("info"),
  LOG_DIR: z.string().min(1).default("./logs"),
  DOCX_SIDECAR_HOST: z.enum(["127.0.0.1", "::1", "localhost"]).default("127.0.0.1"),
  DOCX_SIDECAR_PORT: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(65535))
    .default(3000),
  INTERNAL_SIDECAR_SECRET: z
    .string()
    .refine((value) => value.trim().length > 0)
    .default(developmentSecret),
  STORAGE_BACKEND: z.enum(["local", "oss"]).default("local"),
  LOCAL_STORAGE_DIR: z.string().min(1).default("./.storage"),
  OSS_ENDPOINT: z.string().default("https://oss-cn-hangzhou.aliyuncs.com"),
  OSS_REGION: z.string().default("cn-hangzhou"),
  OSS_BUCKET: z.string().default(""),
  OSS_ACCESS_KEY_ID: z.string().default(""),
  OSS_ACCESS_KEY_SECRET: z.string().default(""),
})

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = environmentSchema.safeParse(env)
  if (!parsed.success) {
    throw new Error(
      `Invalid configuration: ${parsed.error.issues.map(({ path }) => path.join(".")).join(", ")}`,
    )
  }
  const values = parsed.data
  if (
    values.APP_ENV === "prod" &&
    values.INTERNAL_SIDECAR_SECRET.trim().startsWith("dev-only-change-me")
  ) {
    throw new Error("INTERNAL_SIDECAR_SECRET must be a production secret")
  }
  return {
    env: values.APP_ENV,
    logLevel: values.LOG_LEVEL,
    logDir: resolve(workspaceRoot, values.LOG_DIR),
    host: values.DOCX_SIDECAR_HOST === "localhost" ? "127.0.0.1" : values.DOCX_SIDECAR_HOST,
    port: values.DOCX_SIDECAR_PORT,
    secret: values.INTERNAL_SIDECAR_SECRET,
    storage:
      values.STORAGE_BACKEND === "local"
        ? { backend: "local" as const, root: resolve(workspaceRoot, values.LOCAL_STORAGE_DIR) }
        : {
            backend: "oss" as const,
            endpoint: values.OSS_ENDPOINT,
            region: values.OSS_REGION,
            bucket: values.OSS_BUCKET,
            accessKeyId: values.OSS_ACCESS_KEY_ID,
            accessKeySecret: values.OSS_ACCESS_KEY_SECRET,
          },
  }
}
