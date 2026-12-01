import { createHmac } from "node:crypto"
import type { readConfig } from "./config"
import { RequestError } from "./errors"
import {
  docxContentType,
  invalidObjectKey,
  objectNotFound,
  sha256,
  storageFailure,
  type DocxStorage,
} from "./storage"

type OssConfig = Extract<ReturnType<typeof readConfig>["storage"], { backend: "oss" }>

const algorithm = "OSS4-HMAC-SHA256"
const unsignedPayload = "UNSIGNED-PAYLOAD"
const keySegment = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u
const reservedName = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/i

function encodeKey(key: string) {
  const segments = key.split("/")
  // Match shared_py.storage.normalize_object_key, including Windows devices and byte limits.
  if (
    [...key].length > 512 ||
    segments.some(
      (part) =>
        !keySegment.test(part) ||
        /[ .]$/.test(part) ||
        Buffer.byteLength(part) > 255 ||
        reservedName.test(part.split(".", 1)[0].trimEnd()),
    )
  ) {
    throw invalidObjectKey()
  }
  return segments.map(encodeURIComponent).join("/")
}

function endpointUrl({ endpoint, bucket, region, accessKeyId, accessKeySecret }: OssConfig) {
  if (![endpoint, bucket, region, accessKeyId, accessKeySecret].every((value) => value.trim())) {
    throw new Error("OSS_ENDPOINT, OSS_BUCKET, OSS_REGION and OSS access keys are required")
  }
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket)) throw new Error("Invalid OSS_BUCKET")

  const raw = endpoint.replace(/\/+$/, "")
  const address = raw.includes("://") ? raw : `https://${raw}`
  if (!/^https?:\/\/[^/?#\\]+$/.test(address) || address.includes("@") || !URL.canParse(address)) {
    throw new Error("Invalid OSS_ENDPOINT")
  }
  const url = new URL(address)
  if (!url.hostname.startsWith(`${bucket}.`)) url.hostname = `${bucket}.${url.hostname}`
  if (!url.hostname.startsWith(`${bucket}.`)) throw new Error("Invalid OSS_ENDPOINT")
  return url
}

export function createOssStorage(config: OssConfig, fetchObject = globalThis.fetch): DocxStorage {
  const { origin, host } = endpointUrl(config)

  async function request(method: "GET" | "PUT", key: string, bytes?: Uint8Array<ArrayBuffer>) {
    const encodedKey = encodeKey(key)
    const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
    const scope = `${stamp.slice(0, 8)}/${config.region}/oss/aliyun_v4_request`
    const headers: Record<string, string> = {
      host,
      "x-oss-date": stamp,
      "x-oss-content-sha256": unsignedPayload,
      ...(bytes && { "content-type": docxContentType, "x-oss-meta-sha256": sha256(bytes) }),
    }
    const headerLines = Object.keys(headers)
      .sort()
      .map((key) => `${key}:${headers[key]}\n`)
      .join("")
    const canonical = [
      method,
      `/${config.bucket}/${encodedKey}`,
      "",
      headerLines,
      "host",
      unsignedPayload,
    ].join("\n")
    const toSign = [algorithm, stamp, scope, sha256(canonical)].join("\n")
    let signingKey = Buffer.from(`aliyun_v4${config.accessKeySecret}`)
    for (const part of scope.split("/")) {
      signingKey = createHmac("sha256", signingKey).update(part).digest()
    }
    const signature = createHmac("sha256", signingKey).update(toSign).digest("hex")
    headers.authorization = `${algorithm} Credential=${config.accessKeyId}/${scope},AdditionalHeaders=host,Signature=${signature}`

    try {
      const response = await fetchObject(`${origin}/${encodedKey}`, {
        method,
        headers,
        body: bytes,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      })
      if (response.ok) return response
      await response.body?.cancel()
      if (method === "GET" && response.status === 404) throw objectNotFound()
      throw new Error(`OSS ${method} returned HTTP ${response.status}`)
    } catch (error) {
      if (error instanceof RequestError) throw error
      throw storageFailure(error)
    }
  }

  return {
    async read(key) {
      const response = await request("GET", key)
      try {
        return new Uint8Array(await response.arrayBuffer())
      } catch (error) {
        throw storageFailure(error)
      }
    },
    async write(key, bytes) {
      const response = await request("PUT", key, Uint8Array.from(bytes))
      await response.body?.cancel()
      return { storage_key: key, sha256: sha256(bytes), size_bytes: bytes.byteLength }
    },
  }
}
