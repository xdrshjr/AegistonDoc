import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createDocument,
  deleteDocument,
  readMemoryFile,
  updateDocument,
  writeMemoryFile,
  type DocumentInfo,
  type DocumentKind,
} from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/workbench/common"
import {
  documentOptions,
  uploadDocx,
  workspaceKeys,
  type WorkspaceOptions,
} from "../lib/collab-api"

export type CreateMode = "new" | "upload"

export function CreateDocumentDialog({
  mode,
  defaultTemplateId,
  templates,
  options,
  close,
  created,
}: {
  mode: CreateMode
  defaultTemplateId?: string
  templates: DocumentInfo[]
  options: WorkspaceOptions
  close: () => void
  created: (doc: DocumentInfo) => void | Promise<void>
}) {
  const action = useAction()
  const [title, setTitle] = useState("")
  const [kind, setKind] = useState<DocumentKind>("document")
  const [templateId, setTemplateId] = useState(defaultTemplateId ?? "")
  const [file, setFile] = useState<File>()
  const [draft, setDraft] = useState<DocumentInfo>()
  const upload = mode === "upload"
  const valid =
    Boolean(title.trim()) && (!upload || Boolean(file?.name.toLowerCase().endsWith(".docx")))
  const templateChoices = templates.filter(
    (item) =>
      item.id === defaultTemplateId ||
      (item.status !== "archived" && item.storage_key && item.format === "docx"),
  )

  return (
    <Modal title={upload ? "上传 DOCX" : "新建文档"} close={() => !action.busy && close()}>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!valid) return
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
                    template_id: upload ? undefined : templateId || undefined,
                  },
                })
              ).data
            if (upload && file) {
              setDraft(document)
              await created(await uploadDocx(options, document.id, file))
            } else {
              await created(document)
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
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <Field label="文档类型">
          <Select
            value={kind}
            disabled={Boolean(defaultTemplateId || draft) || action.busy}
            onChange={(event) =>
              setKind(event.target.value === "template" ? "template" : "document")
            }
          >
            <option value="document">文档</option>
            <option value="template">模板</option>
          </Select>
        </Field>
        {!upload && (
          <Field label="起始模板">
            <Select
              value={templateId}
              disabled={action.busy}
              onChange={(event) => setTemplateId(event.target.value)}
            >
              <option value="">空白文档</option>
              {templateChoices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Feedback error={action.error} />
        <Button type="submit" disabled={action.busy || !valid}>
          {action.busy ? "正在处理…" : upload ? "确认上传" : "创建文档"}
        </Button>
      </form>
    </Modal>
  )
}

type DocumentDialogProps = {
  document: DocumentInfo
  options: WorkspaceOptions
  close: () => void
}

export function RenameDocumentDialog({
  document,
  options,
  close,
  renamed,
}: DocumentDialogProps & { renamed: (doc: DocumentInfo) => void | Promise<void> }) {
  const action = useAction()
  const [title, setTitle] = useState(document.title)
  const trimmedTitle = title.trim()
  const valid = Boolean(trimmedTitle) && trimmedTitle !== document.title

  return (
    <Modal title="重命名文档" close={() => !action.busy && close()}>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!valid) return
          void action.run(async () => {
            const { data } = await updateDocument({
              ...documentOptions(options, document.id),
              body: { title: trimmedTitle },
            })
            await renamed(data)
          })
        }}
      >
        <Field label="文档名称">
          <Input
            value={title}
            required
            maxLength={255}
            disabled={action.busy}
            onChange={(event) => setTitle(event.target.value)}
          />
        </Field>
        <Feedback error={action.error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={action.busy || !valid}>
            保存名称
          </Button>
          <Action type="button" disabled={action.busy} onClick={close}>
            取消
          </Action>
        </div>
      </form>
    </Modal>
  )
}

export function DeleteDialog({
  document,
  options,
  close,
  deleted,
}: DocumentDialogProps & { deleted: () => void | Promise<void> }) {
  const action = useAction()
  return (
    <Modal
      title="删除文档"
      description={`将删除「${document.title}」及其已保存的内容。此操作无法撤销。`}
      close={() => !action.busy && close()}
    >
      <div className="flex gap-2">
        <Button
          type="button"
          variant="destructive"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await deleteDocument(documentOptions(options, document.id))
              await deleted()
            })
          }
        >
          确认删除
        </Button>
        <Action type="button" disabled={action.busy} onClick={close}>
          取消
        </Action>
      </div>
      <Feedback error={action.error} />
    </Modal>
  )
}

export function MemoryDialog({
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
  const [draft, setDraft] = useState<string>()
  const listKey = [...workspaceKeys(options.headers["X-Workspace-ID"]), "memories"]
  const contentKey = [...listKey, path]
  const content = useQuery({
    queryKey: contentKey,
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
            readOnly={!writable || action.busy}
            onChange={writable ? (event) => setDraft(event.target.value) : undefined}
          />
          <Feedback error={action.error} />
          {writable && (
            <Button
              type="button"
              disabled={action.busy || draft === undefined || draft === content.data}
              onClick={() =>
                void action.run(async () => {
                  const { data } = await writeMemoryFile({
                    ...options,
                    body: { path, content_markdown: value },
                  })
                  await cache.cancelQueries({ queryKey: contentKey, exact: true })
                  cache.setQueryData(contentKey, data.content_markdown)
                  void cache.invalidateQueries({ queryKey: listKey, exact: true })
                  close()
                })
              }
            >
              保存记忆
            </Button>
          )}
        </>
      )}
    </Modal>
  )
}
