import { useQuery } from "@tanstack/react-query"
import {
  completeDocumentUpload,
  listDocuments,
  listMemoryFiles,
  presignDocumentDownload,
  presignDocumentUpload,
  type DocumentFormat,
  type ConvertedContent,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import type { AuthClient } from "@workspace/api-client/auth"

export function workspaceOptions(auth: AuthClient, workspaceId: string) {
  return {
    client: auth.client,
    headers: { "X-Workspace-ID": workspaceId },
    throwOnError: true as const,
  }
}

export type WorkspaceOptions = ReturnType<typeof workspaceOptions>

export function useWorkspaceOptions(workspaceId: string) {
  return workspaceOptions(useAuthClient(), workspaceId)
}

export function documentOptions(options: WorkspaceOptions, docId: string, leaseToken?: string) {
  return {
    ...options,
    path: { doc_id: docId },
    headers: { ...options.headers, "X-Document-Lease-Token": leaseToken },
  }
}

export const workspaceKeys = (workspaceId: string) => ["collab-workbench", workspaceId]
export const documentListKey = (workspaceId: string) => [...workspaceKeys(workspaceId), "documents"]
export const documentDetailKey = (workspaceId: string, docId: string) => [
  ...documentListKey(workspaceId),
  docId,
]

export function useWorkspaceDocuments(options: WorkspaceOptions) {
  return useQuery({
    queryKey: documentListKey(options.headers["X-Workspace-ID"]),
    queryFn: async ({ signal }) => (await listDocuments({ ...options, signal })).data,
  })
}

export function useWorkspaceMemories(options: WorkspaceOptions) {
  return useQuery({
    queryKey: [...workspaceKeys(options.headers["X-Workspace-ID"]), "memories"],
    queryFn: async ({ signal }) => (await listMemoryFiles({ ...options, signal })).data,
  })
}

export async function downloadDocx(options: WorkspaceOptions, docId: string, signal: AbortSignal) {
  const { data } = await presignDocumentDownload({ ...documentOptions(options, docId), signal })
  const response = await fetch(data.url, { method: data.method, headers: data.headers, signal })
  if (!response.ok) throw new Error(`文档下载失败（${response.status}）`)
  return response.arrayBuffer()
}

export async function uploadDocx(
  options: WorkspaceOptions,
  docId: string,
  body: Blob | ArrayBuffer,
  leaseToken?: string,
) {
  const document = documentOptions(options, docId, leaseToken)
  const { data: signed } = await presignDocumentUpload(document)
  const response = await fetch(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body,
  })
  if (!response.ok) throw new Error(`文档上传失败（${response.status}）`)
  return (
    await completeDocumentUpload({ ...document, body: { upload_token: signed.upload_token } })
  ).data
}

export const formatNames = { docx: "DOCX", markdown: "Markdown", latex: "LaTeX" }
const extensions = { docx: ".docx", markdown: ".md", latex: ".tex" }

export function downloadExport(title: string, format: DocumentFormat, content: ConvertedContent) {
  const blob =
    format === "docx" && content.docx_base64
      ? new Blob(
          [Uint8Array.from(atob(content.docx_base64), (character) => character.charCodeAt(0))],
          {
            type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        )
      : new Blob([content.text ?? ""], { type: "text/plain;charset=utf-8" })
  const link = document.createElement("a")
  link.href = URL.createObjectURL(blob)
  link.download = title.replace(/\.docx$/i, "") + extensions[format]
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function readSession(key: string) {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeSession(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value)
  } catch {
    // The current tab still works when session storage is disabled.
  }
}
