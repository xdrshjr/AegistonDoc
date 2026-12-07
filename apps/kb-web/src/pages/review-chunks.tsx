import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  getKbChunkFigureUrl,
  listKbDocumentChunks,
  listKbKnowledgeVersions,
  reembedKbChunk,
  updateKbChunk,
  type KbDocumentChunkInfo,
} from "@workspace/api-client/kb"
import { zUpdateKbChunk } from "@workspace/api-client/kb/zod"
import { Input } from "@workspace/ui/components/input"
import { ListGroupHeader, ListRow, TableCell, TableRow } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Feedback,
  Field,
  Modal,
  PageControls,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"
import { Formula } from "../components/formula"
import { Filter, FormDialog, KbTable, ReviewWrite } from "../components/kb-controls"
import { fieldText, formatBbox, numeric, pageSize, storageUrl, useKbOptions } from "../lib/kb-api"

const chunkTypes = ["text", "formula", "table", "figure"]

function cellText(value: unknown) {
  if (value == null) return ""
  return typeof value === "object" ? JSON.stringify(value) : String(value)
}

function ChunkTable({ chunk }: { chunk: KbDocumentChunkInfo }) {
  const { headers, rows, continued_pages: pages } = chunk.structured_data
  const columns = Array.isArray(headers) ? headers.map(cellText) : []
  const values = Array.isArray(rows) ? rows.filter(Array.isArray) : []
  return (
    <>
      {Array.isArray(pages) && pages.length > 1 && (
        <p className="mb-2 text-muted-foreground">
          跨页: <span className={numeric}>{pages.map((page) => "p." + page).join(", ")}</span>
        </p>
      )}
      {columns.length ? (
        <KbTable label="切片结构化表格" columns={columns}>
          {values.map((row, index) => (
            <TableRow key={index}>
              {row.map((cell, column) => (
                <TableCell
                  key={column}
                  className={typeof cell === "number" ? "text-right " + numeric : undefined}
                >
                  {cellText(cell)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </KbTable>
      ) : (
        <p className="whitespace-pre-wrap">{chunk.content}</p>
      )}
    </>
  )
}

function Figure({ chunk }: { chunk: KbDocumentChunkInfo }) {
  const options = useKbOptions()
  const action = useAction()
  const [url, setUrl] = useState<string>()
  const summary: unknown = chunk.structured_data.vl_summary ?? chunk.structured_data.vision_vl
  const details =
    typeof summary === "object" && summary !== null && !Array.isArray(summary)
      ? Object.entries(summary)
      : []
  const labels: Record<string, string> = {
    title: "标题",
    chart_type: "图表类型",
    summary: "摘要",
    extracted_metrics: "指标",
    devices_mentioned: "涉及设备",
  }
  return (
    <div className="space-y-2">
      {details.length > 0 ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {details.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-muted-foreground">{labels[key] ?? key}</dt>
              <dd
                className={key === "extracted_metrics" ? numeric + " break-words" : "break-words"}
              >
                {cellText(value)}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="whitespace-pre-wrap">{cellText(summary) || chunk.content}</p>
      )}
      {chunk.figure_oss_key && (
        <Action
          variant="surface"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              const { data } = await getKbChunkFigureUrl({
                ...options,
                path: { chunk_id: chunk.id },
              })
              setUrl(storageUrl(data.url))
            })
          }
        >
          {url ? "刷新原文框图" : "加载原文框图"}
        </Action>
      )}
      <Feedback error={action.error} />
      {url && (
        <img
          src={url}
          className="max-h-96 max-w-full object-contain"
          alt={"原文框图 · " + formatBbox(chunk.page_no)}
          referrerPolicy="no-referrer"
        />
      )}
    </div>
  )
}

function VersionHistory({ id, close }: { id: string; close: () => void }) {
  const options = useKbOptions()
  const [page, setPage] = useState(1)
  const versions = useQuery({
    queryKey: ["kb", "versions", "chunk", id, page],
    queryFn: async ({ signal }) =>
      (
        await listKbKnowledgeVersions({
          ...options,
          signal,
          query: { entity_type: "chunk", entity_id: id, page, page_size: pageSize },
        })
      ).data,
  })
  return (
    <Modal title="版本历史" close={close}>
      <QueryStatus
        pending={versions.isPending}
        error={versions.error}
        empty={versions.data?.items.length === 0}
      />
      <ol>
        {versions.data?.items.map((version) => (
          <li key={version.id}>
            <ListRow className="block px-0">
              <details>
                <summary className="cursor-pointer">
                  <span className={numeric}>
                    v{version.version_no} · {version.created_at}
                  </span>
                  {version.change_reason && <span className="ml-2">{version.change_reason}</span>}
                </summary>
                {version.changed_by_id && (
                  <p className={numeric + " mt-1 text-muted-foreground"}>{version.changed_by_id}</p>
                )}
                <pre
                  className={
                    numeric +
                    " mt-2 overflow-x-auto rounded-[6px] bg-[var(--bg-subtle)] p-2 text-[13px] leading-[20px]"
                  }
                >
                  {JSON.stringify(version.snapshot, null, 2)}
                </pre>
              </details>
            </ListRow>
          </li>
        ))}
      </ol>
      <PageControls page={page} total={versions.data?.total ?? 0} change={setPage} />
    </Modal>
  )
}

function ChunkRow({ chunk }: { chunk: KbDocumentChunkInfo }) {
  const options = useKbOptions()
  const cache = useQueryClient()
  const reembed = useAction()
  const [editing, setEditing] = useState(false)
  const [history, setHistory] = useState(false)
  const embeddingModel = chunk.has_embedding ? chunk.embedding_model : undefined
  const refresh = () =>
    Promise.all([
      cache.invalidateQueries({ queryKey: ["kb", "documents", "chunks", chunk.document_id] }),
      cache.invalidateQueries({ queryKey: ["kb", "versions", "chunk", chunk.id] }),
    ])

  return (
    <article className="border-b border-[var(--line-subtle)]">
      <ListRow className="flex-wrap">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Chip dot="accent">{chunk.content_type}</Chip>
          <span className={numeric}>{formatBbox(chunk.page_no, chunk.bbox)}</span>
          <span className="break-words text-muted-foreground">{chunk.section_path || "—"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Chip dot={chunk.has_embedding ? "emerald" : "muted"} title={embeddingModel || undefined}>
            {chunk.has_embedding ? "向量就绪" : "向量待生成"}
            {embeddingModel && " · " + embeddingModel}
          </Chip>
          <Action onClick={() => setHistory(true)}>版本历史</Action>
          <ReviewWrite>
            <Action disabled={reembed.busy} onClick={() => setEditing(true)}>
              校对切片
            </Action>
            {!chunk.has_embedding && chunk.content.trim() !== "" && (
              <Action
                disabled={reembed.busy}
                onClick={() =>
                  void reembed.run(async () => {
                    await reembedKbChunk({ ...options, path: { chunk_id: chunk.id } })
                    await refresh()
                  })
                }
              >
                {reembed.busy ? "生成中…" : "重新生成向量"}
              </Action>
            )}
          </ReviewWrite>
        </div>
      </ListRow>
      <div className="px-4 py-3">
        <Feedback error={reembed.error} />
        {chunk.content_type === "formula" && (chunk.latex_content || chunk.content) ? (
          <Formula latex={chunk.latex_content || chunk.content} />
        ) : chunk.content_type === "table" ? (
          <ChunkTable chunk={chunk} />
        ) : chunk.content_type === "figure" ? (
          <Figure chunk={chunk} />
        ) : (
          <p className="whitespace-pre-wrap">{chunk.content}</p>
        )}
      </div>
      {history && <VersionHistory id={chunk.id} close={() => setHistory(false)} />}
      {editing && (
        <ReviewWrite>
          <FormDialog
            title="校对切片"
            submit="保存切片"
            close={() => setEditing(false)}
            save={async (fields) => {
              const body = zUpdateKbChunk.parse({
                content: fieldText(fields, "content"),
                latex_content: fieldText(fields, "latex_content") || null,
                section_path: fieldText(fields, "section_path").trim(),
                change_reason: fieldText(fields, "change_reason").trim(),
              })
              await updateKbChunk({ ...options, path: { chunk_id: chunk.id }, body })
              await refresh()
            }}
          >
            <Field label="切片正文">
              <Textarea name="content" defaultValue={chunk.content} />
            </Field>
            <Field label="LaTeX 源码">
              <Textarea
                name="latex_content"
                className={numeric}
                defaultValue={chunk.latex_content ?? ""}
              />
            </Field>
            <Field label="章节路径">
              <Input name="section_path" maxLength={512} defaultValue={chunk.section_path} />
            </Field>
            <Field label="变更原因">
              <Textarea name="change_reason" maxLength={256} />
            </Field>
          </FormDialog>
        </ReviewWrite>
      )}
    </article>
  )
}

export function Chunks({ documentId }: { documentId: string }) {
  const options = useKbOptions()
  const [contentType, setContentType] = useState<string>()
  const [pageNumber, setPageNumber] = useState("")
  const [page, setPage] = useState(1)
  const pageNo = Number(pageNumber)
  const query = {
    content_type: contentType,
    page_no: Number.isSafeInteger(pageNo) && pageNo > 0 ? pageNo : undefined,
    page,
    page_size: pageSize,
  }
  const chunks = useQuery({
    queryKey: ["kb", "documents", "chunks", documentId, query],
    queryFn: async ({ signal }) =>
      (
        await listKbDocumentChunks({
          ...options,
          signal,
          path: { doc_id: documentId },
          query,
        })
      ).data,
  })
  const hasFilters = Boolean(contentType || pageNumber)
  function clearFilters() {
    setContentType(undefined)
    setPageNumber("")
    setPage(1)
  }
  return (
    <section aria-label="多模态切片">
      <ListGroupHeader>
        多模态切片 <span className={numeric}>{chunks.data?.total}</span>
      </ListGroupHeader>
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        <Filter
          label="切片类型"
          items={chunkTypes}
          value={contentType}
          change={(value) => {
            setContentType(value)
            setPage(1)
          }}
        />
        <Input
          aria-label="切片页码"
          placeholder="页码"
          type="number"
          min={1}
          className={"h-8 w-24 text-[13px] leading-[20px] " + numeric}
          value={pageNumber}
          onChange={(event) => {
            setPageNumber(event.target.value)
            setPage(1)
          }}
        />
        {hasFilters && (
          <Action size="sm" variant="outline" onClick={clearFilters}>
            清除筛选
          </Action>
        )}
      </div>
      <QueryStatus
        pending={chunks.isPending}
        error={chunks.error}
        empty={chunks.data?.items.length === 0}
        onRetry={() => void chunks.refetch()}
        filtered={hasFilters}
        onResetFilters={clearFilters}
      />
      {chunks.data?.items.map((chunk) => (
        <ChunkRow key={chunk.id} chunk={chunk} />
      ))}
      <PageControls page={page} total={chunks.data?.total ?? 0} change={setPage} />
    </section>
  )
}
