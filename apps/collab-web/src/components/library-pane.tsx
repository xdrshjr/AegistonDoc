import { useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createDocument,
  deleteDocument,
  listDocuments,
  listMemoryFiles,
  readMemoryFile,
  writeMemoryFile,
  type DocumentInfo,
  type DocumentKind,
} from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import { ListGroupHeader } from "@workspace/ui/components/table"
import {
  Action,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/phase2/common"
import {
  documentListKey,
  documentOptions,
  uploadDocx,
  workspaceKeys,
  type WorkspaceOptions,
} from "../lib/collab-api"

type CreateMode = "new" | "upload"

function CreateDocumentDialog({
  mode,
  templates,
  options,
  close,
  created,
}: {
  mode: CreateMode
  templates: DocumentInfo[]
  options: WorkspaceOptions
  close: () => void
  created: (doc: DocumentInfo) => void
}) {
  const action = useAction()
  const [title, setTitle] = useState("")
  const [kind, setKind] = useState<DocumentKind>("document")
  const [templateId, setTemplateId] = useState("")
  const [file, setFile] = useState<File>()
  const [draft, setDraft] = useState<DocumentInfo>()
  const upload = mode === "upload"
  return (
    <Modal title={upload ? "上传 DOCX" : "新建文档"} close={() => !action.busy && close()}>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!title.trim() || (upload && !file?.name.toLowerCase().endsWith(".docx"))) return
          void action.run(async () => {
            const document =
              draft ??
              (
                await createDocument({
                  ...options,
                  body: {
                    title: title.trim(),
                    doc_kind: kind,
                    defer_upload: upload,
                    template_id: templateId || undefined,
                  },
                })
              ).data
            if (file) {
              setDraft(document)
              created(await uploadDocx(options, document.id, file))
            } else {
              created(document)
            }
          })
        }}
      >
        {upload && (
          <Field label="DOCX 文件">
            <Input
              type="file"
              accept=".docx"
              disabled={action.busy}
              onChange={(event) => {
                const selected = event.target.files?.[0]
                setFile(selected)
                if (selected && !title) setTitle(selected.name.replace(/\.docx$/i, ""))
              }}
            />
          </Field>
        )}
        <Field label="文档名称">
          <Input
            value={title}
            required
            maxLength={255}
            disabled={Boolean(draft) || action.busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field label="文档类型">
          <Select
            value={kind}
            disabled={Boolean(draft) || action.busy}
            onChange={(e) => setKind(e.target.value === "template" ? "template" : "document")}
          >
            <option value="document">文档</option>
            <option value="template">模板</option>
          </Select>
        </Field>
        {!upload && (
          <Field label="起始模板">
            <Select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
              <option value="">空白文档</option>
              {templates
                .filter((item) => item.storage_key && item.format === "docx")
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
            </Select>
          </Field>
        )}
        <Feedback error={action.error} />
        <Button
          type="submit"
          disabled={
            action.busy || !title.trim() || (upload && !file?.name.toLowerCase().endsWith(".docx"))
          }
        >
          {action.busy ? "正在处理…" : upload ? "确认上传" : "创建文档"}
        </Button>
      </form>
    </Modal>
  )
}

function MemoryDialog({
  path,
  options,
  writable,
  close,
}: {
  path: string
  options: WorkspaceOptions
  writable: boolean
  close: () => void
}) {
  const action = useAction()
  const cache = useQueryClient()
  const workspaceId = options.headers["X-Workspace-ID"]
  const [draft, setDraft] = useState<string>()
  const key = [...workspaceKeys(workspaceId), "memories"]
  const content = useQuery({
    queryKey: [...key, path],
    queryFn: async ({ signal }) => {
      try {
        return (await readMemoryFile({ ...options, signal, query: { path } })).data.content_markdown
      } catch (error) {
        if ((error as { response?: { status?: number } }).response?.status === 404) return ""
        throw error
      }
    },
  })
  const value = draft ?? content.data ?? ""
  return (
    <Modal title={path} description="工作空间记忆" close={() => !action.busy && close()}>
      <QueryStatus
        pending={content.isPending}
        error={content.error}
        onRetry={() => void content.refetch()}
      />
      {content.isSuccess && (
        <>
          <Textarea
            aria-label="记忆内容"
            rows={12}
            className="font-mono"
            value={value}
            readOnly={!writable}
            onChange={(event) => setDraft(event.target.value)}
          />
          {writable && (
            <Button
              disabled={action.busy || draft === undefined}
              onClick={() =>
                void action.run(async () => {
                  if (!writable) return
                  await writeMemoryFile({ ...options, body: { path, content_markdown: value } })
                  await cache.invalidateQueries({ queryKey: key })
                  close()
                })
              }
            >
              保存记忆
            </Button>
          )}
          <Feedback error={action.error} />
        </>
      )}
    </Modal>
  )
}

function DeleteDialog({
  document,
  options,
  close,
  deleted,
}: {
  document: DocumentInfo
  options: WorkspaceOptions
  close: () => void
  deleted: () => void
}) {
  const action = useAction()
  return (
    <Modal
      title="删除文档"
      description={`将删除「${document.title}」及其已保存的内容。此操作无法撤销。`}
      close={() => !action.busy && close()}
    >
      <div className="flex gap-2">
        <Button
          variant="destructive"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await deleteDocument(documentOptions(options, document.id))
              deleted()
            })
          }
        >
          确认删除
        </Button>
        <Action disabled={action.busy} onClick={close}>
          取消
        </Action>
      </div>
      <Feedback error={action.error} />
    </Modal>
  )
}

export function LibraryPane({
  options,
  documents,
  selected,
  writable,
  select,
  children,
}: {
  options: WorkspaceOptions
  documents: ReturnType<typeof useWorkspaceDocuments>
  selected?: DocumentInfo
  writable: boolean
  select: (id: string) => void
  children: ReactNode
}) {
  const workspaceId = options.headers["X-Workspace-ID"]
  const cache = useQueryClient()
  const [search, setSearch] = useState("")
  const [create, setCreate] = useState<CreateMode>()
  const [memory, setMemory] = useState<string>()
  const [deleting, setDeleting] = useState<DocumentInfo>()
  const memories = useQuery({
    queryKey: [...workspaceKeys(workspaceId), "memories"],
    queryFn: async ({ signal }) => (await listMemoryFiles({ ...options, signal })).data,
  })
  const paths = new Set([
    "/outline.md",
    "/glossary.md",
    ...(memories.data ?? []).map((item) => item.path),
  ])
  const records = documents.data ?? []
  const result = records.filter((doc) =>
    doc.title.toLowerCase().includes(search.trim().toLowerCase()),
  )
  return (
    <section
      aria-label="空间文档与线程"
      className="min-h-0 min-w-0 overflow-auto border-r border-[var(--line-panel)]"
    >
      <div className="space-y-2 p-3">
        <h2 className="text-sm font-semibold">空间文档</h2>
        <Input
          aria-label="搜索文档和模板"
          placeholder="搜索文档和模板"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {writable && (
          <div className="flex flex-wrap gap-1">
            <Action onClick={() => setCreate("new")}>
              <Icons.Plus />
              新建文档
            </Action>
            <Action onClick={() => setCreate("upload")}>
              <Icons.Upload />
              上传 DOCX
            </Action>
          </div>
        )}
      </div>
      <QueryStatus
        pending={documents.isPending}
        error={documents.error}
        onRetry={() => void documents.refetch()}
      />
      {(["document", "template"] as const).map((kind) => {
        const items = result.filter((doc) => doc.doc_kind === kind)
        return (
          <section key={kind} aria-label={kind === "document" ? "文档列表" : "模板列表"}>
            <ListGroupHeader>{kind === "document" ? "文档" : "模板"}</ListGroupHeader>
            <ul>
              {items.map((doc) => (
                <li
                  key={doc.id}
                  className="flex min-h-9 items-center border-b border-[var(--line-subtle)] px-2"
                >
                  <Action
                    className="min-w-0 flex-1 justify-start"
                    aria-pressed={selected?.id === doc.id}
                    data-selected={selected?.id === doc.id}
                    onClick={() => select(doc.id)}
                  >
                    <Icons.Doc />
                    <span title={doc.title} className="truncate">
                      {doc.title}
                    </span>
                  </Action>
                  {writable && selected?.id === doc.id && (
                    <Action aria-label="删除所选文档" onClick={() => setDeleting(doc)}>
                      删除
                    </Action>
                  )}
                </li>
              ))}
            </ul>
            {documents.isSuccess && items.length === 0 && (
              <QueryStatus empty pending={false} error={null} filtered={Boolean(search.trim())} />
            )}
          </section>
        )
      })}
      <section aria-label="空间记忆">
        <ListGroupHeader>空间记忆</ListGroupHeader>
        <QueryStatus
          pending={memories.isPending}
          error={memories.error}
          onRetry={() => void memories.refetch()}
        />
        <ul className="px-2">
          {[...paths].map((path) => (
            <li key={path}>
              <Action className="font-mono" onClick={() => setMemory(path)}>
                {path}
              </Action>
            </li>
          ))}
        </ul>
      </section>
      {children}
      {writable && create && (
        <CreateDocumentDialog
          mode={create}
          templates={records.filter((doc) => doc.doc_kind === "template")}
          options={options}
          close={() => setCreate(undefined)}
          created={(doc) => {
            cache.setQueryData<DocumentInfo[]>(documentListKey(workspaceId), (items = []) => [
              doc,
              ...items.filter((item) => item.id !== doc.id),
            ])
            void cache.invalidateQueries({ queryKey: documentListKey(workspaceId) })
            setCreate(undefined)
            select(doc.id)
          }}
        />
      )}
      {memory && (
        <MemoryDialog
          path={memory}
          options={options}
          writable={writable}
          close={() => setMemory(undefined)}
        />
      )}
      {writable && deleting && (
        <DeleteDialog
          document={deleting}
          options={options}
          close={() => setDeleting(undefined)}
          deleted={() => {
            cache.setQueryData<DocumentInfo[]>(documentListKey(workspaceId), (items = []) =>
              items.filter((doc) => doc.id !== deleting.id),
            )
            void cache.invalidateQueries({ queryKey: documentListKey(workspaceId) })
            setDeleting(undefined)
          }}
        />
      )}
    </section>
  )
}

export function useWorkspaceDocuments(options: WorkspaceOptions) {
  return useQuery({
    queryKey: documentListKey(options.headers["X-Workspace-ID"]),
    queryFn: async ({ signal }) => (await listDocuments({ ...options, signal })).data,
  })
}
