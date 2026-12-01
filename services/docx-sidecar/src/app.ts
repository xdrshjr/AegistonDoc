import { createHash, timingSafeEqual } from "node:crypto"
import { createServerAutomationHost, type AutomationHost } from "@docx-editor.dev/core/automation"
import { zValidator } from "@hono/zod-validator"
import type { DocxExportResponse, DocxInspectRequest } from "@workspace/api-client/collab"
import {
  zDocxApplyOpsRequest,
  zDocxExportRequest,
  zDocxInspectRequest,
} from "@workspace/api-client/collab/zod"
import { applyDocOps, inspectDocument } from "@workspace/docx-agent-bridge"
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import type { Logger } from "pino"
import { version } from "../package.json"
import { RequestError } from "./errors"
import { serviceName } from "./logger"
import type { DocxStorage } from "./storage"

interface AppOptions {
  secret: string
  storage: DocxStorage
  logger: Logger
}

const errorBody = (code: string, message: string) => ({ error: { code, message } })
const hashSecret = (secret: string) => createHash("sha256").update(secret).digest()

function decodeDocx(input: string): Uint8Array {
  const bytes = Buffer.from(input, "base64")
  if (!bytes.length || bytes.toString("base64") !== input) {
    throw new RequestError(400, "invalid_base64", "docx_base64 must contain valid base64")
  }
  return bytes
}

function withDocument<T>(bytes: Uint8Array, run: (host: AutomationHost) => T): T {
  const opened = createServerAutomationHost(bytes)
  if (!opened.ok) throw new RequestError(422, "invalid_docx", "Could not open the DOCX document")
  try {
    return run(opened.host)
  } finally {
    opened.host.dispose()
  }
}

function save(host: AutomationHost) {
  const saved = host.save()
  if (!saved.ok)
    throw new RequestError(422, "invalid_docx", "Could not serialize the DOCX document")
  return saved.bytes
}

export function createApp({ secret, storage, logger }: AppOptions) {
  if (!secret.trim()) throw new Error("INTERNAL_SIDECAR_SECRET is required")
  const expected = hashSecret(secret)
  const app = new Hono<{ Variables: { log: Logger } }>()

  app.use("*", async (c, next) => {
    const traceparent = c.req.header("traceparent")
    const request_id = c.req.header("x-request-id")
    if (traceparent) c.header("traceparent", traceparent)
    if (request_id) c.header("x-request-id", request_id)
    const log = logger.child({ traceparent, request_id, method: c.req.method, path: c.req.path })
    c.set("log", log)
    const start = performance.now()
    await next()
    log.info({ status: c.res.status, duration_ms: performance.now() - start }, "HTTP request")
  })

  app.use("/internal/*", async (c, next) => {
    const supplied = hashSecret(c.req.header("x-internal-secret") ?? "")
    if (!timingSafeEqual(supplied, expected)) {
      return c.json(errorBody("unauthorized", "Invalid internal secret"), 401)
    }
    await next()
  })

  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status === 400) {
      return c.json(errorBody("invalid_json", "Malformed JSON request body"), 400)
    }
    if (error instanceof RequestError) {
      if (error.status >= 500) c.get("log").error({ err: error }, "Request failed")
      return c.json(errorBody(error.code, error.message), error.status)
    }
    c.get("log").error({ err: error }, "Request failed")
    return c.json(errorBody("internal_error", "Internal server error"), 500)
  })
  app.notFound((c) => c.json(errorBody("not_found", "Route not found"), 404))

  const invalidBody = () =>
    errorBody("invalid_request", "Request body does not match the DOCX schema")
  const read = (source: DocxInspectRequest) =>
    source.storage_key == null ? decodeDocx(source.docx_base64) : storage.read(source.storage_key)

  async function output(
    bytes: Uint8Array,
    key: string | null | undefined,
    includeBytes: boolean,
  ): Promise<DocxExportResponse> {
    const inline = () => Buffer.from(bytes).toString("base64")
    if (key == null) return { docx_base64: inline() }
    const stored = await storage.write(key, bytes)
    return { ...stored, ...(includeBytes ? { docx_base64: inline() } : {}) }
  }

  app.get("/healthz", (c) => c.json({ service: serviceName, status: "ok", version }))

  app.post(
    "/internal/docx/inspect",
    zValidator("json", zDocxInspectRequest, (result, c) => {
      if (!result.success) return c.json(invalidBody(), 422)
    }),
    async (c) => {
      const bytes = await read(c.req.valid("json"))
      return c.json(withDocument(bytes, (host) => inspectDocument(host)))
    },
  )

  app.post(
    "/internal/docx/apply-ops",
    zValidator("json", zDocxApplyOpsRequest, (result, c) => {
      if (!result.success) return c.json(invalidBody(), 422)
    }),
    async (c) => {
      const request = c.req.valid("json")
      const source = await read(request)
      const { bytes, ...changes } = withDocument(source, (host) => {
        const result = applyDocOps(host, request.ops, request)
        return { ...result, bytes: result.applied_op_ids.length ? save(host) : source }
      })
      return c.json({
        ...changes,
        ...(await output(
          bytes,
          request.output_storage_key ?? request.storage_key,
          request.return_docx_base64,
        )),
      })
    },
  )

  app.post(
    "/internal/docx/export",
    zValidator("json", zDocxExportRequest, (result, c) => {
      if (!result.success) return c.json(invalidBody(), 422)
    }),
    async (c) => {
      const request = c.req.valid("json")
      const bytes = withDocument(await read(request), save)
      return c.json(await output(bytes, request.output_storage_key, request.return_docx_base64))
    },
  )

  return app
}
