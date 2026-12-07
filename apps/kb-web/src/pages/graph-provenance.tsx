import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  getKbDocumentDetail,
  getKbDocumentDownloadUrl,
  type ConflictSide,
  type GraphEdgeItem,
  type GraphProvenanceResponse,
  type KbTripleInfo,
  type ProvenanceChunkItem,
} from "@workspace/api-client/kb"
import { Icons } from "@workspace/ui/components/icons"
import { ListGroupHeader, ListRow } from "@workspace/ui/components/table"
import { Action, Chip, QueryStatus, Select } from "@workspace/ui/workbench/common"
import { Status } from "../components/kb-controls"
import { PdfProvenanceViewer } from "../components/pdf-provenance-viewer"
import type { GraphSelection } from "../lib/graph-model"
import { formatBbox, numeric, useKbOptions } from "../lib/kb-api"

type Anchor = {
  id: string
  documentId: string
  documentTitle?: string
  chunkId?: string | null
  pageNo?: number | null
  bbox?: readonly number[] | null
}

function fromTriple(triple?: KbTripleInfo | GraphEdgeItem | ConflictSide): Anchor | undefined {
  if (!triple?.document_id) return
  return {
    id: "triple:" + ("id" in triple ? triple.id : triple.triple_id),
    documentId: triple.document_id,
    documentTitle: "document_title" in triple ? triple.document_title : undefined,
    chunkId: triple.chunk_id,
    pageNo: triple.page_no,
    bbox: triple.bbox,
  }
}

function fromChunk(chunk?: ProvenanceChunkItem): Anchor | undefined {
  if (!chunk) return
  return {
    id: "chunk:" + chunk.chunk_id,
    documentId: chunk.document_id,
    chunkId: chunk.chunk_id,
    pageNo: chunk.page_no,
    bbox: chunk.bbox,
  }
}

function MetricDetails({
  value,
  unit,
  condition,
}: {
  value?: string | null
  unit?: string | null
  condition?: string
}) {
  const metric = [value, unit].filter(Boolean).join(" ")
  if (!metric && !condition) return null
  return (
    <div className="flex flex-wrap gap-x-2 text-xs text-[var(--fg-secondary)]">
      {metric && <span className={numeric}>{metric}</span>}
      {condition && <span>{condition}</span>}
    </div>
  )
}

function TripleSummary({ triple }: { triple: KbTripleInfo }) {
  return (
    <span className="break-words">
      {triple.subject_name} → <span className="font-medium">{triple.predicate}</span> →{" "}
      {triple.object_name}
    </span>
  )
}

function ConflictRow({
  side,
  label,
  locate,
}: {
  side: ConflictSide
  label: "A" | "B"
  locate: (anchor: Anchor | undefined) => void
}) {
  return (
    <ListRow twoLine className="gap-2 px-4 text-[12px] leading-[18px]">
      <div className="min-w-0 space-y-1">
        <p className="text-[14px] leading-[21px] font-medium break-words">{side.document_title}</p>
        <MetricDetails value={side.value} unit={side.unit} condition={side.condition} />
        <p className={`${numeric} text-[var(--fg-secondary)]`}>
          {formatBbox(side.page_no, side.bbox)}
        </p>
      </div>
      <Action className="shrink-0 text-primary" onClick={() => locate(fromTriple(side))}>
        定位 {label} 原文
      </Action>
    </ListRow>
  )
}

function SourceViewer({ anchor, data }: { anchor: Anchor; data?: GraphProvenanceResponse }) {
  const options = useKbOptions()
  const documentChunks = data?.chunks.filter((chunk) => chunk.document_id === anchor.documentId)
  const excerpt = documentChunks?.find((chunk) => chunk.chunk_id === anchor.chunkId)
  const metadata = excerpt ?? documentChunks?.[0]
  const path = { doc_id: anchor.documentId }
  const detail = useQuery({
    queryKey: ["kb", "documents", "detail", anchor.documentId],
    queryFn: async ({ signal }) => (await getKbDocumentDetail({ ...options, signal, path })).data,
    enabled: !metadata,
  })
  const download = useQuery({
    queryKey: ["kb", "documents", "graph-download", anchor.documentId],
    queryFn: async ({ signal }) =>
      (await getKbDocumentDownloadUrl({ ...options, signal, path })).data,
    enabled: !metadata,
  })
  const pageNo = anchor.pageNo ?? excerpt?.page_no ?? 1
  const activeBbox = anchor.bbox ?? (excerpt?.page_no === pageNo ? excerpt.bbox : null)
  const otherAnchors = [
    ...(documentChunks ?? []).map(fromChunk),
    ...(data?.triples ?? []).map(fromTriple),
    ...(data?.conflicts ?? []).flatMap(({ side_a, side_b }) => [
      fromTriple(side_a),
      fromTriple(side_b),
    ]),
  ]
  const allPageBboxes = otherAnchors.flatMap((item) =>
    item?.documentId === anchor.documentId && item.pageNo != null && item.bbox
      ? [{ pageNo: item.pageNo, bbox: item.bbox }]
      : [],
  )
  return (
    <PdfProvenanceViewer
      key={anchor.documentId}
      source={{
        id: anchor.id + ":" + pageNo + ":" + (activeBbox?.join() ?? ""),
        documentId: anchor.documentId,
        documentTitle:
          metadata?.document_title ||
          anchor.documentTitle ||
          detail.data?.title ||
          anchor.documentId,
        fileName: metadata?.file_name ?? detail.data?.file_name,
        mimeType: metadata?.mime_type ?? detail.data?.mime_type,
        downloadUrl: metadata?.download_url ?? download.data?.url,
        pageNo,
        activeBbox,
        allPageBboxes,
        sectionPath: excerpt?.section_path,
        content: excerpt?.content,
        contentType: excerpt?.content_type,
        latexContent: excerpt?.latex_content,
        figureUrl: excerpt?.figure_url,
      }}
    />
  )
}

export function GraphProvenance({
  selection,
  data,
  pending,
  error,
  onExpandEntity,
}: {
  selection?: GraphSelection
  data?: GraphProvenanceResponse
  pending: boolean
  error: unknown
  onExpandEntity: (name: string) => void
}) {
  const [target, setTarget] = useState<Anchor>()
  const edge = selection?.kind === "triple" ? selection.edge : undefined
  const selectedTriple =
    selection?.kind === "triple"
      ? data?.triples.find((triple) => triple.id === selection.tripleId)
      : undefined
  const anchor =
    target ??
    fromTriple(selectedTriple ?? (selection?.kind === "entity" ? data?.triples[0] : undefined)) ??
    fromChunk(data?.chunks[0]) ??
    (!pending ? fromTriple(edge) : undefined)
  const metric = selectedTriple ?? edge

  return (
    <aside
      aria-label="图谱溯源检查器"
      className="min-w-0 border-t border-border bg-[var(--bg-panel)] xl:w-[348px] xl:shrink-0 xl:border-t-0 xl:border-l"
    >
      <ListGroupHeader>
        <Icons.Doc /> 溯源检查器
      </ListGroupHeader>
      {!selection && (
        <p className="px-4 py-4 text-[13px] leading-[20px] text-[var(--fg-secondary)]">
          选择节点或关系查看原文与关联证据。
        </p>
      )}
      {selection?.kind === "entity" && (
        <div className="space-y-2 border-b border-[var(--line-subtle)] px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-medium break-all">{selection.name}</h2>
            {selection.node && <Chip>{selection.node.label}</Chip>}
          </div>
          <Action variant="outline" onClick={() => onExpandEntity(selection.name)}>
            以该实体为中心展开
          </Action>
        </div>
      )}
      {selection?.kind === "triple" && (
        <div className="space-y-2 border-b border-[var(--line-subtle)] px-4 py-3">
          <h2 className="font-medium break-words">
            {selectedTriple ? (
              <TripleSummary triple={selectedTriple} />
            ) : edge ? (
              `${selection.subject ?? edge.source} → ${edge.predicate} → ${selection.object ?? edge.target}`
            ) : (
              "三元组溯源"
            )}
          </h2>
          {metric && (
            <MetricDetails
              value={metric.metric_value}
              unit={metric.metric_unit}
              condition={metric.condition}
            />
          )}
          {metric?.review_status && <Status value={metric.review_status} />}
          {!selection.tripleId && (
            <p className="text-xs text-[var(--fg-secondary)]">此关系缺少三元组标识。</p>
          )}
        </div>
      )}
      <QueryStatus pending={pending} error={error} empty={!!data && !anchor} />
      {!!data && data.chunks.length > 1 && (
        <label className="flex items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2 text-[13px] leading-[20px] font-medium">
          <span className="shrink-0">来源切片</span>
          <Select
            aria-label="来源切片"
            className={`h-8 min-w-0 flex-1 ${numeric}`}
            value={anchor?.chunkId ?? ""}
            onChange={(event) =>
              setTarget(
                fromChunk(data.chunks.find((chunk) => chunk.chunk_id === event.target.value)),
              )
            }
          >
            <option value="" disabled>
              选择来源切片
            </option>
            {data.chunks.map((chunk) => (
              <option key={chunk.chunk_id} value={chunk.chunk_id}>
                {formatBbox(chunk.page_no)} · {chunk.content_type} ·{" "}
                {chunk.section_path || chunk.document_title}
              </option>
            ))}
          </Select>
        </label>
      )}
      {anchor && <SourceViewer anchor={anchor} data={data} />}
      {!!data?.conflicts.length && (
        <section aria-label="关联指标冲突" className="border-t border-[var(--line-subtle)]">
          <ListGroupHeader>
            关联指标冲突 <span className={numeric}>{data.conflicts.length}</span>
          </ListGroupHeader>
          {data.conflicts.map((conflict) => (
            <div
              key={
                conflict.conflict_id ?? `${conflict.side_a.triple_id}:${conflict.side_b.triple_id}`
              }
            >
              <div className="space-y-1 border-b border-[var(--line-subtle)] px-4 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-medium break-all">{conflict.metric_key}</h3>
                  <Chip
                    dot={
                      conflict.severity === "high"
                        ? "rose"
                        : conflict.severity === "medium"
                          ? "amber"
                          : "muted"
                    }
                  >
                    {conflict.severity}
                  </Chip>
                </div>
                <p className="text-xs text-[var(--fg-secondary)]">{conflict.summary}</p>
              </div>
              <ConflictRow side={conflict.side_a} label="A" locate={setTarget} />
              <ConflictRow side={conflict.side_b} label="B" locate={setTarget} />
            </div>
          ))}
        </section>
      )}
      {!!data?.triples.length && (
        <section aria-label="关联三元组" className="border-t border-[var(--line-subtle)]">
          <ListGroupHeader>
            关联三元组 <span className={numeric}>{data.triples.length}</span>
          </ListGroupHeader>
          {data.triples.map((triple) => {
            const source = fromTriple(triple)
            return (
              <ListRow key={triple.id} twoLine className="items-start gap-2 px-3">
                <Action
                  aria-pressed={anchor?.id === source?.id}
                  className="h-auto min-w-0 flex-col items-start gap-1 py-1 text-left whitespace-normal aria-pressed:text-primary"
                  onClick={() => setTarget(source)}
                >
                  <TripleSummary triple={triple} />
                  <MetricDetails
                    value={triple.metric_value}
                    unit={triple.metric_unit}
                    condition={triple.condition}
                  />
                  <span className={`text-xs text-[var(--fg-secondary)] ${numeric}`}>
                    {formatBbox(triple.page_no ?? 1, triple.bbox)}
                  </span>
                </Action>
                <Status value={triple.review_status} />
              </ListRow>
            )
          })}
        </section>
      )}
    </aside>
  )
}
