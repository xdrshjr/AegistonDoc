import { spawn } from "node:child_process"
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceRoot } from "./config"
import { RequestError } from "./errors"
import { invalidObjectKey, objectNotFound, storageFailure, type DocxStorage } from "./storage"

export const workspacePython = join(
  workspaceRoot,
  ".venv",
  ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
)

const helper = join(workspaceRoot, "services", "docx-sidecar", "local_storage.py")

export function createLocalStorage(root: string): DocxStorage {
  // Python owns the bucket lock and the paired object/metadata replacements.
  async function invoke(method: "get" | "put", key: string, bytes?: Uint8Array): Promise<Buffer> {
    if (key.includes("\0")) throw invalidObjectKey()
    try {
      return await exchange(method, key, bytes)
    } catch (error) {
      if (error instanceof RequestError) throw error
      throw storageFailure(error)
    }
  }

  async function exchange(method: "get" | "put", key: string, bytes?: Uint8Array) {
    // File-backed stdio works without Windows named pipes and keeps DOCX bytes out of argv.
    const dir = await mkdtemp(join(tmpdir(), "docx-sidecar-io-"))
    const inputPath = join(dir, "input")
    const outputPath = join(dir, "output")
    try {
      if (bytes) await writeFile(inputPath, bytes, { flag: "wx", mode: 0o600 })
      await using output = await open(outputPath, "wx", 0o600)
      await using input = bytes ? await open(inputPath, "r") : undefined
      await new Promise<void>((resolve, reject) => {
        const child = spawn(workspacePython, ["-I", "-B", helper, method, root, key], {
          windowsHide: true,
          stdio: [input?.fd ?? "ignore", output.fd, "ignore"],
        })
        child.once("error", reject)
        child.once("close", (code, signal) => {
          if (code === 0) resolve()
          else if (code === 2) reject(invalidObjectKey())
          else if (code === 3) reject(objectNotFound())
          else reject(new Error(`Local storage worker exited with ${code ?? signal}`))
        })
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  return {
    read: (key) => invoke("get", key),
    async write(key, bytes) {
      const output = await invoke("put", key, bytes)
      const { sha256, size_bytes } = JSON.parse(output.toString("utf8"))
      return { storage_key: key, sha256, size_bytes }
    },
  }
}
