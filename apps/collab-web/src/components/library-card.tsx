import type { Ref } from "react"
import type { LibraryDocType, LibraryDocumentInfo } from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { ListRow } from "@workspace/ui/components/table"
import { Chip } from "@workspace/ui/workbench/common"
import { getDocumentTone } from "../lib/document-format"

export const libraryDocTypes: Record<LibraryDocType, string> = {
  paper: "论文",
  datasheet: "数据手册",
  manual: "手册",
  book: "图书",
  report: "报告",
  standard: "标准",
  other: "其他",
}

export const titleButton =
  "block h-auto max-w-full border-0 p-0 text-left text-[14px] leading-[21px] whitespace-normal text-foreground wrap-anywhere"

export type OpenDocument = (id: string, trigger: HTMLElement) => void

type LibraryDocumentProps = {
  doc: LibraryDocumentInfo
  selected: boolean
  onOpen: OpenDocument
  triggerRef?: Ref<HTMLButtonElement>
}

function documentType(value: string) {
  return libraryDocTypes[value as LibraryDocType] ?? value
}

export function DocumentType({ value }: { value: string }) {
  return <Chip>{documentType(value)}</Chip>
}

function publicationInfo(doc: LibraryDocumentInfo) {
  return (
    [doc.authors?.join("、"), doc.venue, doc.published_year].filter(Boolean).join(" · ") ||
    "出版信息未收录"
  )
}

function coverFormat(doc: LibraryDocumentInfo) {
  switch (doc.mime_type?.split(";")[0].trim().toLowerCase()) {
    case "application/pdf":
      return "PDF"
    case "text/markdown":
    case "text/x-markdown":
      return "MD"
    case "text/plain":
      return "TXT"
  }

  const fileName = doc.file_name?.toLowerCase() ?? ""
  if (fileName.endsWith(".pdf")) return "PDF"
  if (fileName.endsWith(".md") || fileName.endsWith(".markdown")) return "MD"
  if (fileName.endsWith(".txt")) return "TXT"
  return documentType(doc.doc_type)
}

export function LibraryDocumentCard({ doc, selected, onOpen, triggerRef }: LibraryDocumentProps) {
  const type = documentType(doc.doc_type)
  const publication = publicationInfo(doc)

  return (
    <article
      data-selected={selected}
      className="collab-gallery-card relative grid min-w-0 grid-cols-1 content-start rounded-[10px]"
    >
      <div
        aria-hidden="true"
        data-tone={getDocumentTone(doc.id)}
        className="collab-gallery-cover relative col-start-1 row-start-1 grid h-[132px] place-items-center rounded-t-[9px]"
      >
        <span className="absolute top-2 left-2 rounded-[5px] border border-[var(--line-control)] bg-[var(--bg-panel)] px-1.5 text-[10px] leading-[17px] text-muted-foreground">
          {type}
        </span>
        <div className="collab-gallery-paper h-[106px] w-[92px] rounded-[6px] px-2.5 py-2">
          <span className="font-mono text-[10px] leading-[14px] font-medium">
            {coverFormat(doc)}
          </span>
          <div className="collab-gallery-paper-lines" />
        </div>
      </div>
      <button
        ref={triggerRef}
        type="button"
        title={doc.title}
        aria-expanded={selected}
        className="px-3.5 pt-3 text-start text-[14px] leading-5 font-medium outline-none after:absolute after:inset-0 after:rounded-[10px] focus-visible:after:ring-2 focus-visible:after:ring-ring"
        onClick={(event) => onOpen(doc.id, event.currentTarget)}
      >
        <span className="line-clamp-2 break-words">{doc.title}</span>
      </button>
      <p
        title={publication}
        className="truncate px-3.5 pt-1 text-[12px] leading-[18px] text-muted-foreground"
      >
        {publication}
      </p>
      <div className="flex min-w-0 items-center gap-1.5 px-3.5 pt-1 pb-3 text-[12px] leading-[18px] whitespace-nowrap text-muted-foreground tabular-nums">
        <span>{type}</span>
        <span aria-hidden="true">·</span>
        <span>{doc.page_count ?? 0} 页</span>
      </div>
    </article>
  )
}

export function LibraryDocumentList({ doc, selected, onOpen, triggerRef }: LibraryDocumentProps) {
  return (
    <ListRow
      twoLine
      className="relative data-[selected=true]:bg-[var(--bg-hover)]"
      data-selected={selected}
    >
      <div className="min-w-0">
        <Button
          ref={triggerRef}
          variant="link"
          aria-expanded={selected}
          className={`${titleButton} after:absolute after:inset-0`}
          onClick={(event) => onOpen(doc.id, event.currentTarget)}
        >
          {doc.title}
        </Button>
        <p className="text-[12px] leading-[18px] text-muted-foreground wrap-anywhere">
          {publicationInfo(doc)}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 text-[12px] text-muted-foreground">
        <DocumentType value={doc.doc_type} />
        <span className="tabular-nums">{doc.page_count ?? 0} 页</span>
      </div>
    </ListRow>
  )
}
