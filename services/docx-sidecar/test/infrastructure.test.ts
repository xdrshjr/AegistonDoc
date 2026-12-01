import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { developmentSecret, readConfig } from "../src/config"
import { createLogger } from "../src/logger"
import { createOssStorage } from "../src/oss-storage"
import { docxContentType, sha256 } from "../src/storage"

afterEach(() => vi.useRealTimers())

describe("Sidecar configuration", () => {
  it("loads safe defaults and normalizes localhost to an explicit loopback address", () => {
    expect(readConfig({})).toMatchObject({
      env: "dev",
      secret: developmentSecret,
      host: "127.0.0.1",
      port: 3000,
      logLevel: "info",
      storage: { backend: "local" },
    })
    expect(readConfig({ DOCX_SIDECAR_HOST: "localhost" }).host).toBe("127.0.0.1")
    expect(readConfig({ DOCX_SIDECAR_HOST: "::1" }).host).toBe("::1")
  })

  it.each(["0.0.0.0", "::", "192.168.1.2", "localhost.example.com"])(
    "rejects a non-loopback host %s",
    (DOCX_SIDECAR_HOST) => {
      expect(() => readConfig({ DOCX_SIDECAR_HOST })).toThrow("DOCX_SIDECAR_HOST")
    },
  )

  it.each([undefined, "", "  ", developmentSecret, "dev-only-change-me-custom"])(
    "rejects a missing, blank or development production secret (%s)",
    (INTERNAL_SIDECAR_SECRET) => {
      expect(() => readConfig({ APP_ENV: "prod", INTERNAL_SIDECAR_SECRET })).toThrow(
        "INTERNAL_SIDECAR_SECRET",
      )
    },
  )

  it("accepts configured production values and shared Python log levels", () => {
    expect(
      readConfig({
        APP_ENV: "prod",
        INTERNAL_SIDECAR_SECRET: "production-test-secret",
        LOG_LEVEL: "WARNING",
        DOCX_SIDECAR_PORT: "3400",
        STORAGE_BACKEND: "oss",
      }),
    ).toMatchObject({ env: "prod", logLevel: "warn", port: 3400, storage: { backend: "oss" } })
  })
})

describe("Sidecar logs", () => {
  it("appends development logs across logger instances and opens a new UTC date file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docx-sidecar-logs-"))
    try {
      const terminal = { write: vi.fn() }
      const options = { env: "dev", logLevel: "info", logDir: dir } as const
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-12-01T23:59:00Z"))
      const logger = createLogger(options, terminal)
      logger.info({ request_id: "first" }, "First request")
      createLogger(options, terminal).info({ request_id: "second" }, "Second request")
      vi.setSystemTime(new Date("2026-12-02T00:01:00Z"))
      logger.debug("Below configured log level")
      logger.info("Next day")

      expect((await readdir(dir)).sort()).toEqual([
        "docx-sidecar-2026-12-01.jsonl",
        "docx-sidecar-2026-12-02.jsonl",
      ])
      const entries = async (day: string) =>
        (await readFile(join(dir, `docx-sidecar-${day}.jsonl`), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      expect(await entries("2026-12-01")).toMatchObject([
        { service: "docx-sidecar", request_id: "first", msg: "First request" },
        { service: "docx-sidecar", request_id: "second", msg: "Second request" },
      ])
      expect(await entries("2026-12-02")).toMatchObject([{ msg: "Next day" }])
      expect(terminal.write.mock.calls[0][0].trimEnd()).toMatch(/ info docx-sidecar First request$/)
      expect(terminal.write).toHaveBeenCalledTimes(3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("writes a single structured JSON line to stdout in production", async () => {
    const dir = await mkdtemp(join(tmpdir(), "docx-sidecar-prod-logs-"))
    try {
      const stdout = { write: vi.fn<(line: string) => void>() }
      createLogger({ env: "prod", logLevel: "info", logDir: dir }, stdout).info(
        { request_id: "request-1" },
        "Ready",
      )
      expect(await readdir(dir)).toEqual([])
      expect(stdout.write).toHaveBeenCalledTimes(1)
      expect(JSON.parse(stdout.write.mock.calls[0][0])).toMatchObject({
        service: "docx-sidecar",
        request_id: "request-1",
        msg: "Ready",
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

const ossConfig = {
  backend: "oss",
  bucket: "private-docs",
  endpoint: "oss-cn-hangzhou.aliyuncs.com",
  region: "cn-hangzhou",
  accessKeyId: "test-id",
  accessKeySecret: "test-secret",
} as const

describe("OSS storage", () => {
  it("matches Python's OSS V4 signatures and sends native GET and PUT requests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-01T08:21:21.653Z"))
    const fetchObject = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("DOCX"))
      .mockResolvedValueOnce(new Response(null, { headers: { etag: '"etag"' } }))
    const storage = createOssStorage(ossConfig, fetchObject)
    const key = "drafts/文稿 1.docx"
    const bytes = new TextEncoder().encode("DOCX")
    const url =
      "https://private-docs.oss-cn-hangzhou.aliyuncs.com/drafts/%E6%96%87%E7%A8%BF%201.docx"
    const auth =
      "OSS4-HMAC-SHA256 Credential=test-id/20261201/cn-hangzhou/oss/aliyun_v4_request,AdditionalHeaders=host,Signature="

    expect(await storage.read(key)).toEqual(bytes)
    expect(await storage.write(key, bytes)).toEqual({
      storage_key: key,
      sha256: sha256(bytes),
      size_bytes: 4,
    })
    expect(fetchObject).toHaveBeenNthCalledWith(
      1,
      url,
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: {
          host: "private-docs.oss-cn-hangzhou.aliyuncs.com",
          "x-oss-date": "20261201T082121Z",
          "x-oss-content-sha256": "UNSIGNED-PAYLOAD",
          authorization: auth + "d78c964f2ba0f5de3dbacdf3b1a33bf18a4b7596e9de09b1e7b9cc89df445468",
        },
      }),
    )
    expect(fetchObject).toHaveBeenNthCalledWith(
      2,
      url,
      expect.objectContaining({
        method: "PUT",
        body: bytes,
        headers: expect.objectContaining({
          "content-type": docxContentType,
          "x-oss-meta-sha256": sha256(bytes),
          authorization: auth + "fb753d376b251b77fe1b8bf6d01b6e6638aea2488eff8f2b9b7aaabbd3a7afbf",
        }),
      }),
    )
  })

  it("maps a missing GET to 404 and upstream HTTP or network failures to 502", async () => {
    const fetchObject = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    const storage = createOssStorage(ossConfig, fetchObject)
    await expect(storage.read("missing.docx")).rejects.toMatchObject({ status: 404 })
    await expect(storage.read("blocked.docx")).rejects.toMatchObject({ status: 502 })
    await expect(storage.read("network-error.docx")).rejects.toMatchObject({ status: 502 })
    await expect(storage.write("missing-bucket.docx", new Uint8Array())).rejects.toMatchObject({
      status: 502,
    })
  })

  it("rejects invalid OSS configuration and keys before making requests", async () => {
    expect(() => createOssStorage({ ...ossConfig, endpoint: "https://example.com/path" })).toThrow(
      "OSS_ENDPOINT",
    )
    expect(() => createOssStorage({ ...ossConfig, accessKeySecret: "" })).toThrow("required")
    const fetchObject = vi.fn<typeof fetch>()
    const storage = createOssStorage(ossConfig, fetchObject)
    for (const key of [
      "a//b.docx",
      "../invalid.docx",
      "foo/CON .docx",
      "a\\b.docx",
      "a/docx.",
      "文".repeat(86),
    ]) {
      await expect(storage.read(key)).rejects.toMatchObject({ status: 400 })
    }
    expect(fetchObject).not.toHaveBeenCalled()
  })
})
