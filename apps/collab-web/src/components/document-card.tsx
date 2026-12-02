import type { DocumentInfo } from "@workspace/api-client/collab"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Icons } from "@workspace/ui/components/icons"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@workspace/ui/components/table"
import { formatNames } from "../lib/collab-api"
import {
  formatBytes,
  formatRelativeTime,
  getDocumentTone,
  statusMeta,
} from "../lib/document-format"

export type DocumentActions = {
  writable: boolean
  updatingStatus: boolean
  open: (doc: DocumentInfo) => void
  createFromTemplate: (doc: DocumentInfo) => void
  rename: (doc: DocumentInfo) => void
  toggleArchive: (doc: DocumentInfo) => void
  remove: (doc: DocumentInfo) => void
}

type DocumentProps = { doc: DocumentInfo; actions: DocumentActions }

function DocumentMenu({ doc, actions, className }: DocumentProps & { className: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        aria-label={`更多操作：${doc.title}`}
        className={`collab-gallery-menu relative z-10 inline-flex size-7 items-center justify-center rounded-[6px] focus-visible:ring-2 focus-visible:ring-ring ${className}`}
      >
        <Icons.MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onClick={() => actions.open(doc)}>打开文档</DropdownMenuItem>
        {actions.writable && (
          <>
            {doc.doc_kind === "template" && (
              <DropdownMenuItem onClick={() => actions.createFromTemplate(doc)}>
                基于此模板新建
              </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={actions.updatingStatus} onClick={() => actions.rename(doc)}>
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={actions.updatingStatus}
              onClick={() => actions.toggleArchive(doc)}
            >
              {doc.status === "archived" ? "恢复文档" : "归档"}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-status-danger"
              disabled={actions.updatingStatus}
              onClick={() => actions.remove(doc)}
            >
              删除文档
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const coverFormat = { docx: "DOCX", markdown: "MD", latex: "TeX" }

function DocumentCover({ doc }: { doc: DocumentInfo }) {
  const template = doc.doc_kind === "template"
  const blank = !doc.storage_key
  return (
    <div
      aria-hidden="true"
      data-tone={getDocumentTone(doc.id)}
      data-template={template}
      data-blank={blank}
      className="collab-gallery-cover relative col-start-1 row-start-1 grid h-[132px] place-items-center rounded-t-[9px]"
    >
      {template && (
        <span className="absolute top-2 left-2 rounded-[5px] border border-[var(--line-control)] bg-[var(--bg-panel)] px-1.5 text-[10px] leading-[17px] text-muted-foreground">
          模板
        </span>
      )}
      <div className="collab-gallery-paper h-[106px] w-[92px] rounded-[6px] px-2.5 py-2">
        <span className="font-mono text-[10px] leading-[14px] font-medium">
          {coverFormat[doc.format]}
        </span>
        <div className="collab-gallery-paper-lines" />
        {blank && <span className="text-[10px] leading-[14px] text-muted-foreground">空白</span>}
      </div>
    </div>
  )
}

function DocumentStatus({ doc, compact = false }: { doc: DocumentInfo; compact?: boolean }) {
  const { dot, label } = statusMeta[doc.status]
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span aria-hidden="true" className="size-[5px] rounded-full" style={{ background: dot }} />
      <span className={compact && doc.status === "active" ? "sr-only" : undefined}>{label}</span>
    </span>
  )
}

function UpdatedTime({ value }: { value: string }) {
  const timestamp = Date.parse(value)
  return (
    <time
      className="truncate"
      dateTime={value}
      title={Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString("zh-CN") : undefined}
    >
      {formatRelativeTime(value)}
    </time>
  )
}

function documentSize(doc: DocumentInfo) {
  return !doc.storage_key && doc.size_bytes === 0 ? "空白" : formatBytes(doc.size_bytes)
}

export function DocumentCard({ doc, actions }: DocumentProps) {
  return (
    <article className="collab-gallery-card relative grid min-w-0 grid-cols-1 content-start rounded-[10px]">
      <DocumentCover doc={doc} />
      <DocumentMenu
        doc={doc}
        actions={actions}
        className="col-start-1 row-start-1 mt-2 mr-2 self-start justify-self-end"
      />
      <button
        type="button"
        title={doc.title}
        className="px-3.5 pt-3 text-start text-[14px] leading-5 font-medium outline-none after:absolute after:inset-0 after:rounded-[10px] focus-visible:after:ring-2 focus-visible:after:ring-ring"
        onClick={() => actions.open(doc)}
      >
        <span className="line-clamp-2 break-words">{doc.title}</span>
      </button>
      <div className="flex min-w-0 items-center gap-1.5 px-3.5 pt-0.5 pb-3 text-[12px] leading-[18px] whitespace-nowrap text-muted-foreground tabular-nums">
        <DocumentStatus doc={doc} compact />
        <span className="font-mono">v{doc.version}</span>
        <span aria-hidden="true">·</span>
        <span>{documentSize(doc)}</span>
        <span aria-hidden="true">·</span>
        <UpdatedTime value={doc.updated_at} />
      </div>
    </article>
  )
}

export function DocumentListTable({
  items,
  actions,
}: {
  items: DocumentInfo[]
  actions: DocumentActions
}) {
  return (
    <div className="overflow-x-auto">
      <Table className="min-w-[680px] whitespace-nowrap">
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="w-full">
              名称
            </TableHead>
            <TableHead scope="col">类型</TableHead>
            <TableHead scope="col">格式</TableHead>
            <TableHead scope="col">状态</TableHead>
            <TableHead scope="col" className="text-end">
              版本
            </TableHead>
            <TableHead scope="col" className="text-end">
              大小
            </TableHead>
            <TableHead scope="col">更新时间</TableHead>
            <TableHead scope="col" className="text-center">
              操作
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((doc) => (
            <TableRow key={doc.id}>
              <TableCell className="max-w-0">
                <button
                  type="button"
                  title={doc.title}
                  className="block max-w-full truncate rounded-sm text-start font-medium hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => actions.open(doc)}
                >
                  {doc.title}
                </button>
              </TableCell>
              <TableCell>{doc.doc_kind === "template" ? "模板" : "文档"}</TableCell>
              <TableCell>{formatNames[doc.format]}</TableCell>
              <TableCell>
                <DocumentStatus doc={doc} />
              </TableCell>
              <TableCell className="text-end font-mono">v{doc.version}</TableCell>
              <TableCell className="text-end">{documentSize(doc)}</TableCell>
              <TableCell className="text-muted-foreground">
                <UpdatedTime value={doc.updated_at} />
              </TableCell>
              <TableCell className="py-1 text-center">
                <DocumentMenu doc={doc} actions={actions} className="" />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}
