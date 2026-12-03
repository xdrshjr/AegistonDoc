import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readZip, WML_NAMESPACE_URI, writeZip } from "@docx-editor.dev/core/store"
import type { DocOp } from "@workspace/api-client/collab"
import {
  zDocxApplyOpsResponse,
  zDocxExportResponse,
  zDocxInspectResponse,
} from "@workspace/api-client/collab/zod"
import pino from "pino"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createApp } from "../src/app"
import { createLocalStorage, workspacePython } from "../src/local-storage"
import { docxContentType, sha256, type DocxStorage } from "../src/storage"

const secret = "local-test-secret"
const paraId = "10000001"
const key = "workspace/文稿 1.docx"
const bytes = writeZip(
  new Map(
    Object.entries({
      "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  </Types>`,
      "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  </Relationships>`,
      "word/document.xml": `<w:document xmlns:w="${WML_NAMESPACE_URI}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
    <w:body><w:p w14:paraId="${paraId}"><w:r><w:t>Original</w:t></w:r></w:p><w:sectPr/></w:body>
  </w:document>`,
    }).map(([name, xml]) => [name, new TextEncoder().encode(xml)]),
  ),
)
const inline = { docx_base64: Buffer.from(bytes).toString("base64") }
const ops: DocOp[] = [
  { op: "replace_paragraph", op_id: "replace", para_id: paraId, text: "Revised" },
  { op: "add_comment", op_id: "comment", para_id: paraId, text: "Check the source." },
]

const requests: string[] = []
const logger = pino({}, { write: (line) => requests.push(line) })
const inlineApp = createApp({ secret, logger, storage: { read: vi.fn(), write: vi.fn() } })
const tempDirs: string[] = []

afterEach(async () => {
  requests.length = 0
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "docx-sidecar-"))
  tempDirs.push(dir)
  return dir
}

function post(
  app: ReturnType<typeof createApp>,
  action: string,
  json: unknown,
  headers: Record<string, string> = { "x-internal-secret": secret },
) {
  return app.request(`/internal/docx/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof json === "string" ? json : JSON.stringify(json),
  })
}

function runPython(root: string, key: string, script: string, input?: Uint8Array) {
  const exchange = join(root, ".fixture-data")
  if (input) writeFileSync(exchange, input)
  execFileSync(workspacePython, ["-I", "-B", "-c", script, root, key, exchange], {
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  })
  return readFileSync(exchange)
}

const setupPythonStorage = `
import asyncio
import sys
from pathlib import Path
from shared_py.storage import LocalObjectStorage
root, key, exchange = sys.argv[1:]
storage = LocalObjectStorage(Path(root), "test-secret")
`

async function localApp(source = bytes): Promise<{
  dir: string
  app: ReturnType<typeof createApp>
  storage: DocxStorage
}> {
  const dir = await tempDir()
  const storage = createLocalStorage(dir)
  const app = createApp({ secret, logger, storage })
  runPython(
    dir,
    key,
    setupPythonStorage +
      `
asyncio.run(storage.put_bytes(key, Path(exchange).read_bytes()))
`,
    source,
  )
  return { dir, app, storage }
}

function documentXml(saved: Uint8Array) {
  const zip = readZip(saved)
  if (!zip.ok) throw new Error(zip.reason)
  const part = zip.entries.get("/word/document.xml") ?? zip.entries.get("word/document.xml")
  return new TextDecoder().decode(part)
}

describe("Sidecar HTTP", () => {
  it("returns health without auth and propagates trace headers to logs and the response", async () => {
    const traceparent = "00-11111111111111111111111111111111-2222222222222222-01"
    const response = await inlineApp.request("/healthz", {
      headers: { traceparent, "x-request-id": "health-check" },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      service: "docx-sidecar",
      status: "ok",
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    })
    expect(response.headers.get("traceparent")).toBe(traceparent)
    expect(response.headers.get("x-request-id")).toBe("health-check")
    expect(requests.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        traceparent,
        request_id: "health-check",
        method: "GET",
        path: "/healthz",
        status: 200,
      }),
    )
  })

  it.each(["inspect", "apply-ops", "export", "unknown"])(
    "requires the secret for %s before inspecting the body",
    async (action) => {
      for (const supplied of [undefined, "wrong-secret"]) {
        const headers: Record<string, string> = {}
        if (supplied) headers["x-internal-secret"] = supplied
        const response = await post(inlineApp, action, "{", headers)
        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } })
      }
    },
  )

  it.each([
    ["inspect", {}, 422, "invalid_request"],
    ["inspect", { ...inline, storage_key: key }, 422, "invalid_request"],
    ["apply-ops", { ...inline, ops: [{ op: "rename_document" }] }, 422, "invalid_request"],
    ["export", { ...inline, output_storage_key: 1 }, 422, "invalid_request"],
    ["inspect", "{", 400, "invalid_json"],
    ["inspect", { docx_base64: "YWJj!" }, 400, "invalid_base64"],
    ["apply-ops", { docx_base64: "eA==", ops: [] }, 422, "invalid_docx"],
    ["export", { docx_base64: "eA==" }, 422, "invalid_docx"],
  ] as const)("rejects invalid %s input with %s", async (action, input, status, code) => {
    const response = await post(inlineApp, action, input)
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ error: { code } })
  })

  it("inspects inline bytes and a Python-written object with the same canonical result", async () => {
    const { app } = await localApp()
    const direct = await post(inlineApp, "inspect", inline)
    const stored = await post(app, "inspect", { storage_key: key })
    expect(direct.status).toBe(200)
    expect(stored.status).toBe(200)
    const canonical = zDocxInspectResponse.parse(await direct.json())
    expect(canonical.paragraphs).toMatchObject([{ para_id: paraId, text: "Original" }])
    expect(await stored.json()).toEqual(canonical)
  })

  it("inspects, edits and exports a stored zero-paragraph DOCX without changing its source", async () => {
    const zip = readZip(bytes)
    if (!zip.ok) throw new Error(zip.reason)
    const entries = new Map(zip.entries)
    entries.set(
      "/word/document.xml",
      new TextEncoder().encode(
        `<document xmlns="${WML_NAMESPACE_URI}"><body><sectPr/></body></document>`,
      ),
    )
    const legacy = writeZip(entries)
    const { app, dir } = await localApp(legacy)
    const stored = { storage_key: key }
    const inspect = await post(app, "inspect", stored)
    expect(inspect.status).toBe(200)
    const initial = zDocxInspectResponse.parse(await inspect.json()).paragraphs
    expect(initial).toMatchObject([{ para_id: expect.stringMatching(/^[0-9A-F]{8}$/), text: "" }])

    const exported = await post(app, "export", stored)
    expect(exported.status).toBe(200)
    const exportedDocx = zDocxExportResponse.parse(await exported.json())
    const inspectedExport = await post(app, "inspect", { docx_base64: exportedDocx.docx_base64 })
    expect(inspectedExport.status).toBe(200)
    expect(zDocxInspectResponse.parse(await inspectedExport.json()).paragraphs).toEqual(initial)

    const target = "workspace/legacy-revised.docx"
    const para_id = initial[0].para_id
    const applied = await post(app, "apply-ops", {
      ...stored,
      output_storage_key: target,
      ops: [{ op: "insert_paragraph", op_id: "insert", para_id, text: "Next", position: "after" }],
    })
    expect(applied.status).toBe(200)
    const result = zDocxApplyOpsResponse.parse(await applied.json())
    expect(result.skipped_ops).toEqual([])
    expect(result.applied_op_ids).toEqual(["insert"])
    const edited = await post(app, "inspect", { storage_key: target })
    expect(edited.status).toBe(200)
    expect(zDocxInspectResponse.parse(await edited.json()).paragraphs).toMatchObject([
      { para_id, text: "" },
      { text: "Next" },
    ])

    const replaced = await post(app, "apply-ops", {
      docx_base64: Buffer.from(legacy).toString("base64"),
      ops: [{ op: "replace_paragraph", op_id: "replace", para_id, text: "Draft" }],
    })
    expect(replaced.status).toBe(200)
    const replacement = zDocxApplyOpsResponse.parse(await replaced.json())
    expect(replacement.skipped_ops).toEqual([])
    expect(replacement.applied_op_ids).toEqual(["replace"])
    const inspectedReplacement = await post(app, "inspect", {
      docx_base64: replacement.docx_base64,
    })
    expect(inspectedReplacement.status).toBe(200)
    expect(zDocxInspectResponse.parse(await inspectedReplacement.json()).paragraphs).toMatchObject([
      { para_id, text: "Draft" },
    ])
    expect(await readFile(join(dir, key))).toEqual(Buffer.from(legacy))
  })

  it("applies inline operations and returns a DOCX with revisions and a comment", async () => {
    const response = await post(inlineApp, "apply-ops", { ...inline, ops, author: "Reviewer" })
    expect(response.status).toBe(200)
    const body = zDocxApplyOpsResponse.parse(await response.json())
    expect(body.applied_op_ids).toEqual(["replace", "comment"])
    expect(body.added_comments).toMatchObject([{ op_id: "comment" }])
    const xml = documentXml(Buffer.from(body.docx_base64!, "base64"))
    expect(xml).toMatch(/<w:ins\b[^>]*w:author="Reviewer"/)
    expect(xml).toMatch(/<w:del\b[^>]*w:author="Reviewer"/)
    expect(xml).toContain("<w:commentRangeStart")
  })

  it("writes tracked edits and Python-compatible metadata, then replays against the saved version", async () => {
    const { app, dir } = await localApp()
    const target = "workspace/revised.docx"
    const applied = await post(app, "apply-ops", {
      storage_key: key,
      output_storage_key: target,
      ops,
    })
    expect(applied.status).toBe(200)
    const raw = await applied.json()
    const body = zDocxApplyOpsResponse.parse(raw)
    const stored = await readFile(join(dir, target))
    expect(body).toMatchObject({
      storage_key: target,
      sha256: sha256(stored),
      size_bytes: stored.byteLength,
      applied_op_ids: ["replace", "comment"],
      skipped_op_ids: [],
      skipped_ops: [],
      reassigned_para_ids: {},
    })
    expect(raw).not.toHaveProperty("docx_base64")
    expect(await readFile(join(dir, key))).toEqual(Buffer.from(bytes))
    const meta = JSON.parse(await readFile(join(dir, ".meta", `${sha256(target)}.json`), "utf8"))
    expect(meta).toEqual({
      key: target,
      sha256: body.sha256,
      size_bytes: stored.byteLength,
      etag: body.sha256,
      content_type: docxContentType,
      updated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    })
    expect(
      runPython(
        dir,
        target,
        setupPythonStorage +
          `
metadata, data = asyncio.run(storage.read_object(key))
assert metadata.key == key
Path(exchange).write_bytes(data)
`,
      ),
    ).toEqual(stored)
    expect(documentXml(stored)).toMatch(/<w:delText>Original<\/w:delText>/)

    const replay = await post(app, "apply-ops", {
      storage_key: target,
      ops,
      applied_op_ids: body.applied_op_ids,
      return_docx_base64: true,
    })
    expect(replay.status).toBe(200)
    expect(zDocxApplyOpsResponse.parse(await replay.json())).toMatchObject({
      storage_key: target,
      sha256: body.sha256,
      docx_base64: stored.toString("base64"),
      applied_op_ids: [],
      skipped_op_ids: ["replace", "comment"],
      skipped_ops: [
        { op_id: "replace", reason: "already_applied" },
        { op_id: "comment", reason: "already_applied" },
      ],
    })
    expect(await readFile(join(dir, target))).toEqual(stored)
  })

  it("normalizes inline export, preserves revisions, and writes export only to the requested key", async () => {
    const { app, dir, storage } = await localApp()
    const edited = await post(inlineApp, "apply-ops", { ...inline, ops })
    const revised = zDocxApplyOpsResponse.parse(await edited.json())
    const direct = await post(inlineApp, "export", { docx_base64: revised.docx_base64 })
    expect(direct.status).toBe(200)
    const directBody = zDocxExportResponse.parse(await direct.json())
    expect(documentXml(Buffer.from(directBody.docx_base64!, "base64"))).toMatch(/<w:ins\b/)
    await storage.write(key, Buffer.from(revised.docx_base64!, "base64"))
    const stored = await post(app, "export", { storage_key: key, output_storage_key: "copy.docx" })
    expect(stored.status).toBe(200)
    const saved = await readFile(join(dir, "copy.docx"))
    expect(zDocxExportResponse.parse(await stored.json())).toMatchObject({
      storage_key: "copy.docx",
      sha256: sha256(saved),
      size_bytes: saved.byteLength,
    })
    const fromStorage = await post(app, "export", { storage_key: key })
    expect(await fromStorage.json()).toEqual(directBody)
    expect(documentXml(saved)).toContain("<w:commentRangeStart")
    expect(await readFile(join(dir, key), "base64")).toBe(revised.docx_base64)
  })

  it("returns 404 for missing objects and protects local keys and filesystem links", async () => {
    const { app, dir } = await localApp()
    const external = await tempDir()
    await symlink(external, join(dir, "link"), "junction")

    const missing = await post(app, "inspect", { storage_key: "missing.docx" })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: "object_not_found" } })
    for (const output_storage_key of [
      "../outside.docx",
      "COM¹.docx",
      ".meta/lock",
      "link/out.docx",
    ]) {
      const response = await post(app, "export", { ...inline, output_storage_key })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: "invalid_object_key" } })
    }
  })
})
