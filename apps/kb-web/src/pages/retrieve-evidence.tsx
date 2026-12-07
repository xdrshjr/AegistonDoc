import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router"
import {
  getKbDocumentDetail,
  getKbDocumentDownloadUrl,
  type CitationItem,
  type ConflictComparison,
} from "@workspace/api-client/kb"
import { ListGroupHeader } from "@workspace/ui/components/table"
import { Action, Chip, QueryStatus } from "@workspace/ui/workbench/common"
import { Formula } from "../components/formula"
import { PdfProvenanceViewer, type ProvenanceSource } from "../components/pdf-provenance-viewer"
import { formatBbox, numeric, storageUrl, useKbOptions } from "../lib/kb-api"

export type LocateEvidence = (source?: ProvenanceSource) => void
export const reviewLink = (id: string) => "/review?document=" + encodeURIComponent(id)

export function RetrieveProvenance({ source }: { source: ProvenanceSource }) {
  const options = useKbOptions()
  const document = useQuery({
    queryKey: ["kb", "documents", source.documentId, "preview"],
    queryFn: async ({ signal }) =>
      (await getKbDocumentDetail({ ...options, signal, path: { doc_id: source.documentId } })).data,
  })
  const download = useQuery({
    queryKey: ["kb", "documents", source.documentId, "signed-preview"],
    queryFn: async ({ signal }) =>
      storageUrl(
        (
          await getKbDocumentDownloadUrl({
            ...options,
            signal,
            path: { doc_id: source.documentId },
          })
        ).data.url,
      ),
  })
  return (
    <>
      <QueryStatus
        pending={document.isPending || download.isPending}
        error={document.error ?? download.error}
      />
      <PdfProvenanceViewer
        key={source.id}
        source={{
          ...source,
          fileName: document.data?.file_name,
          mimeType: document.data?.mime_type,
          downloadUrl: download.data,
        }}
      />
    </>
  )
}

const severity = { high: "rose", medium: "amber", low: "muted" } as const

export function ConflictComparisons({ conflicts }: { conflicts: readonly ConflictComparison[] }) {
  if (conflicts.length === 0) return null
  return (
    <section aria-label="指标冲突对比">
      <ListGroupHeader>指标冲突对比</ListGroupHeader>
      {conflicts.map((conflict) => (
        <article
          key={conflict.conflict_id ?? conflict.side_a.triple_id + ":" + conflict.side_b.triple_id}
          className="border-b border-[var(--line-subtle)]"
        >
          <div className="space-y-1 px-4 pt-3">
            <h3 className="flex flex-wrap items-center gap-2 font-medium break-all">
              {conflict.metric_key}{" "}
              <Chip dot={severity[conflict.severity]}>{conflict.severity}</Chip>
            </h3>
            <p className="text-[var(--fg-secondary)]">{conflict.summary}</p>
          </div>
          <div className="grid divide-y divide-[var(--line-subtle)] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            {(
              [
                ["A", conflict.side_a],
                ["B", conflict.side_b],
              ] as const
            ).map(([label, side]) => (
              <div key={label} className="min-w-0 space-y-1 px-4 py-3">
                <h4 className="text-[13px] leading-[20px] font-medium">来源 {label}</h4>
                <p className="text-[14px] leading-[21px] font-medium break-words">
                  {side.document_title}
                </p>
                <p>
                  <span className={numeric}>
                    {[side.value, side.unit].filter(Boolean).join(" ")}
                  </span>
                  {side.condition && <> · {side.condition}</>}
                </p>
                <p className={numeric}>{formatBbox(side.page_no, side.bbox)}</p>
                <div className="flex flex-wrap gap-3 text-primary">
                  <Link
                    className="hover:underline"
                    to={
                      "/graph?triple=" +
                      encodeURIComponent(side.triple_id) +
                      "&entity=" +
                      encodeURIComponent(conflict.subject_name)
                    }
                  >
                    查看三元组
                  </Link>
                  <Link className="hover:underline" to={reviewLink(side.document_id)}>
                    原文审核
                  </Link>
                </div>
              </div>
            ))}
          </div>
        </article>
      ))}
    </section>
  )
}

export function CitationList({
  label,
  citations,
  locate,
}: {
  label: string
  citations: readonly CitationItem[]
  locate: LocateEvidence
}) {
  return (
    <section aria-label={label}>
      <ListGroupHeader>{label}</ListGroupHeader>
      {citations.length === 0 && <p className="px-4 py-2 text-[var(--fg-secondary)]">暂无引用</p>}
      <ol>
        {citations.map((citation) => (
          <li
            key={citation.index + ":" + citation.chunk_id}
            className="space-y-1 border-b border-[var(--line-subtle)] px-4 py-2"
          >
            <Action
              className="h-auto max-w-full justify-start whitespace-normal text-left text-primary"
              onClick={() =>
                locate({
                  id: citation.document_id + ":" + citation.chunk_id + ":" + citation.index,
                  documentId: citation.document_id,
                  documentTitle: citation.document_title,
                  pageNo: citation.page_no,
                  activeBbox: citation.bbox,
                  allPageBboxes: [],
                  sectionPath: citation.section_path,
                })
              }
            >
              <span className={numeric}>[{citation.index}]</span>
              <span className="text-[14px] leading-[21px] font-medium break-words">
                {citation.document_title}
              </span>
            </Action>
            <p className="flex flex-wrap gap-2 text-[12px] leading-[18px] text-[var(--fg-secondary)]">
              {citation.section_path}{" "}
              <span className={numeric}>{formatBbox(citation.page_no, citation.bbox)}</span>
            </p>
            <blockquote className="border-l-2 border-[var(--line-control)] pl-3 text-[14px] leading-[21px] text-[var(--fg-secondary)] whitespace-pre-wrap break-words">
              {citation.quote}
            </blockquote>
            {citation.latex_content && <Formula latex={citation.latex_content} />}
          </li>
        ))}
      </ol>
    </section>
  )
}
