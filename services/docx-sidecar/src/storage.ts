import { createHash } from "node:crypto"
import { RequestError } from "./errors"

export const docxContentType =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

export interface StoredDocx {
  storage_key: string
  sha256: string
  size_bytes: number
}

export interface DocxStorage {
  read(key: string): Promise<Uint8Array>
  write(key: string, bytes: Uint8Array): Promise<StoredDocx>
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

export function invalidObjectKey() {
  return new RequestError(400, "invalid_object_key", "Invalid storage object key")
}

export function objectNotFound() {
  return new RequestError(404, "object_not_found", "Storage object does not exist")
}

export function storageFailure(cause: unknown) {
  return new RequestError(502, "storage_error", "Storage operation failed", { cause })
}
