import { useCallback, useEffect, useRef, useState } from "react"
import { Link, useSearchParams } from "react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  getKbDocumentDetail,
  getKbDocumentDownloadUrl,
  listKbDocuments,
  reembedKbDocument,
  reviewKbDocument,
  triggerKbDocumentParse,
  type DocType,
} from "@workspace/api-client/kb"
import { zDocType, zReviewDocument, zReviewStatus } from "@workspace/api-client/kb/zod"
import { PermissionGate } from "@workspace/ui/auth"
import { Alert } from "@workspace/ui/components/alert"
import { Icons, IconSlot } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { ListGroupHeader, MetricStrip, TableCell, TableRow } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Feedback,
  Field,
  PageControls,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"
import { Filter, FormDialog, KbTable, Metric, ReviewWrite, Status } from "../components/kb-controls"
import { fieldText, numeric, pageSize, storageUrl, useKbOptions } from "../lib/kb-api"
import { Chunks } from "./review-chunks"

const parseStatuses = ["pending", "parsing", "parsed", "failed"]
type Decision = "approved" | "rejected"

function DocumentDetail({ id, close }: { id: string; close: () => void }) {
  const options = useKbOptions()
  const cache = useQueryClient()
  const action = useAction()
  const reembed = useAction()
  const [reembedMessage, setReembedMessage] = useState<string>()
  const [taskId, setTaskId] = useState<string>()
  const [download, setDownload] = useState<string>()
  const [decision, setDecision] = useState<Decision>()
  const previousStatus = useRef<string>(undefined)
  const scope = { ...options, path: { doc_id: id } }
  const doc = useQuery({
    queryKey: ["kb", "documents", "detail", id],
    queryFn: async ({ signal }) => (await getKbDocumentDetail({ ...scope, signal })).data,
    refetchInterval: ({ state }) => {
      const status = state.data?.parse_status
      return status === "parsing" || (taskId && status === "pending") ? 3000 : false
    },
  })
  const status = doc.data?.parse_status
  useEffect(() => {
    const previous = previousStatus.current
    previousStatus.current = status
    if (
      (previous === "pending" || previous === "parsing") &&
      (status === "parsed" || status === "failed")
    ) {
      void cache.invalidateQueries({ queryKey: ["kb", "documents", "list"] })
      void cache.invalidateQueries({ queryKey: ["kb", "documents", "chunks", id] })
    }
  }, [cache, id, status])
  const refresh = () => cache.invalidateQueries({ queryKey: ["kb", "documents"] })
  const data = doc.data
  const title = data?.title ?? "文献详情"
  const header = (
    <ListGroupHeader className="sticky top-0 z-10">
      <IconSlot>
        <Icons.Doc />
      </IconSlot>
      <h2 className="min-w-0 flex-1 truncate text-[14px] leading-[21px] font-medium" title={title}>
        {title}
      </h2>
      {data && (
        <span className="shrink-0">
          <Status value={data.parse_status} />
        </span>
      )}
      <Action size="icon-sm" aria-label="关闭文献详情" onClick={close}>
        <Icons.Close />
      </Action>
    </ListGroupHeader>
  )
  if (!data) {
    return (
      <section aria-label="文献详情" className="min-w-0">
        {header}
        <QueryStatus pending={doc.isPending} error={doc.error} />
      </section>
    )
  }
  const parseError = [data.provenance?.parse_error_message, data.provenance?.parse_error].find(
    (reason): reason is string => typeof reason === "string" && reason.trim().length > 0,
  )

  function reembedMissingChunks() {
    void reembed.run(async () => {
      setReembedMessage(undefined)
      const {
        data: { embedded_count, skipped_empty_count },
      } = await reembedKbDocument(scope)
      let message = "当前没有缺失向量的切片"
      if (embedded_count > 0) {
        message = `已补算 ${embedded_count} 个切片向量`
      } else if (skipped_empty_count > 0) {
        message = "当前没有可补算向量的切片"
      }
      if (skipped_empty_count > 0) {
        message += ` · 已跳过 ${skipped_empty_count} 个空切片`
      }
      setReembedMessage(message)
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["kb", "documents", "chunks", id] }),
        cache.invalidateQueries({ queryKey: ["kb", "documents", "detail", id] }),
      ])
    })
  }

  return (
    <section aria-label="文献详情" className="min-w-0">
      {header}
      <QueryStatus pending={false} error={doc.error} onRetry={() => void doc.refetch()} />
      {(data.authors.length > 0 || data.venue || data.published_year) && (
        <p className="border-b border-[var(--line-subtle)] px-4 py-2 text-[13px] leading-[20px] text-muted-foreground">
          {[data.authors.join("、"), data.venue].filter(Boolean).join(" · ")}
          {data.published_year && <span className={numeric}> {data.published_year}</span>}
        </p>
      )}
      <MetricStrip className="auto-cols-[minmax(8rem,1fr)] overflow-x-auto">
        <Metric label="切片">{data.chunk_count}</Metric>
        <Metric label="三元组">{data.triple_count}</Metric>
        <Metric label="未裁决冲突">{data.open_conflict_count}</Metric>
        <Metric label="页数">{data.page_count}</Metric>
        <Metric label="SHA-256">
          <span className={numeric} title={data.sha256}>
            {data.sha256.slice(0, 12)}…
          </span>
        </Metric>
      </MetricStrip>
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        <Action
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              setDownload(undefined)
              const { data: url } = await getKbDocumentDownloadUrl(scope)
              const href = storageUrl(url.url)
              setDownload(href)
              window.open(href, "_blank", "noopener,noreferrer")
            })
          }
        >
          <Icons.Download /> 下载原文
        </Action>
        {download && (
          <a
            href={download}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            打开原文链接
          </a>
        )}
        <ReviewWrite>
          <Action
            variant="surface"
            disabled={
              action.busy ||
              reembed.busy ||
              data.parse_status === "parsing" ||
              (!!taskId && data.parse_status === "pending")
            }
            onClick={() =>
              void action.run(async () => {
                const { data: dispatch } = await triggerKbDocumentParse(scope)
                setTaskId(dispatch.celery_task_id)
                await refresh()
              })
            }
          >
            触发解析
          </Action>
          {data.parse_status === "parsed" && data.chunk_count > 0 && (
            <Action disabled={action.busy || reembed.busy} onClick={reembedMissingChunks}>
              {reembed.busy ? "补算中…" : "补算缺失向量"}
            </Action>
          )}
          <Action disabled={action.busy} onClick={() => setDecision("approved")}>
            审核通过
          </Action>
          <Action disabled={action.busy} onClick={() => setDecision("rejected")}>
            驳回
          </Action>
        </ReviewWrite>
        <Status value={data.review_status} />
        <Action className="ml-auto" disabled={doc.isFetching} onClick={() => void refresh()}>
          <Icons.Refresh /> 刷新文献
        </Action>
      </div>
      {data.parse_status === "failed" && (
        <Alert variant="destructive" className="mx-4 mt-2 break-words">
          <p>{parseError ?? "解析失败，请查看异常堆栈"}</p>
          <PermissionGate allowSysRoles={["kb_admin"]}>
            <Link to="/admin/models" className="w-fit underline">
              前往模型与异常日志排查
            </Link>
          </PermissionGate>
        </Alert>
      )}
      {reembedMessage && (
        <p role="status" className="px-4 py-2 text-[13px] leading-[20px] text-muted-foreground">
          {reembedMessage}
        </p>
      )}
      <Feedback error={reembed.error} />
      {taskId && (
        <p role="status" className="px-4 py-2 text-[13px] leading-[20px] text-muted-foreground">
          已派发解析任务 <span className={numeric}>{taskId}</span>
        </p>
      )}
      <Feedback error={action.error} />
      {decision && (
        <ReviewWrite>
          <FormDialog
            title={decision === "approved" ? "审核通过文献" : "驳回文献"}
            submit="确认审核"
            close={() => setDecision(undefined)}
            save={async (fields) => {
              const body = zReviewDocument.parse({
                review_status: decision,
                change_reason: fieldText(fields, "change_reason").trim(),
              })
              await reviewKbDocument({ ...scope, body })
              await refresh()
            }}
          >
            <Field label="变更原因">
              <Textarea name="change_reason" maxLength={256} />
            </Field>
          </FormDialog>
        </ReviewWrite>
      )}
      <Chunks documentId={id} />
    </section>
  )
}

export function Documents() {
  const options = useKbOptions()
  const [params, setParams] = useSearchParams()
  const selected = params.get("document")
  const detail = useRef<HTMLElement>(null)
  const selectedLink = useRef<HTMLAnchorElement>(null)
  const [q, setSearch] = useState("")
  const [type, setType] = useState<DocType>()
  const [parseStatus, setParseStatus] = useState<string>()
  const [reviewStatus, setReviewStatus] = useState<string>()
  const [page, setPage] = useState(1)
  const closeDetail = useCallback(() => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete("document")
      return next
    })
    selectedLink.current?.focus()
  }, [setParams])

  useEffect(() => {
    if (selected) detail.current?.focus()
  }, [selected])

  useEffect(() => {
    if (!selected) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return
      if (window.matchMedia?.("(min-width: 80rem)").matches) return
      // Check before the portaled dialog handles Escape and removes itself.
      if (window.document.querySelector('[role="dialog"][data-open]')) return
      event.preventDefault()
      closeDetail()
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [selected, closeDetail])

  const query = {
    q: q.trim() || undefined,
    doc_type: type,
    parse_status: parseStatus,
    review_status: reviewStatus,
    page,
    page_size: pageSize,
  }
  const documents = useQuery({
    queryKey: ["kb", "documents", "list", query],
    queryFn: async ({ signal }) => (await listKbDocuments({ ...options, signal, query })).data,
  })
  const hasFilters = Boolean(q.trim() || type || parseStatus || reviewStatus)
  function clearFilters() {
    setSearch("")
    setType(undefined)
    setParseStatus(undefined)
    setReviewStatus(undefined)
    setPage(1)
  }
  return (
    <div
      className={
        selected
          ? "xl:grid xl:h-full xl:min-h-0 xl:grid-cols-[minmax(22rem,2fr)_minmax(0,3fr)] xl:overflow-hidden"
          : undefined
      }
    >
      <section
        aria-label="文献列表"
        className={
          selected ? "min-w-0 xl:h-full xl:overflow-y-auto xl:border-r xl:border-border" : "min-w-0"
        }
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-1.5">
          <Input
            aria-label="PGroonga 文献关键词"
            placeholder="搜索文献关键词（PGroonga）"
            className="h-8 w-60 text-[13px] leading-[20px]"
            type="search"
            value={q}
            onChange={(event) => {
              setSearch(event.target.value)
              setPage(1)
            }}
          />
          <Filter
            label="文献类型"
            items={zDocType.options}
            value={type}
            change={(value) => {
              setType(value)
              setPage(1)
            }}
          />
          <Filter
            label="解析状态"
            items={parseStatuses}
            value={parseStatus}
            change={(value) => {
              setParseStatus(value)
              setPage(1)
            }}
          />
          <Filter
            label="文献审核状态"
            items={zReviewStatus.options}
            value={reviewStatus}
            change={(value) => {
              setReviewStatus(value)
              setPage(1)
            }}
          />
          {hasFilters && (
            <Action size="sm" variant="outline" onClick={clearFilters}>
              清除筛选
            </Action>
          )}
        </div>
        <ListGroupHeader>
          文献列表 <span className={numeric}>{documents.data?.total}</span>
        </ListGroupHeader>
        <QueryStatus
          pending={documents.isPending}
          error={documents.error}
          empty={documents.data?.items.length === 0}
          onRetry={() => void documents.refetch()}
          filtered={hasFilters}
          onResetFilters={clearFilters}
        />
        {!!documents.data?.items.length && (
          <KbTable label="文献" columns={["标题", "类型", "刊物与年份", "解析", "审核"]}>
            {documents.data.items.map((doc) => {
              const search = new URLSearchParams(params)
              search.set("document", doc.id)
              return (
                <TableRow
                  key={doc.id}
                  className={selected === doc.id ? "bg-[var(--bg-subtle)]" : undefined}
                >
                  <TableCell>
                    <Link
                      ref={selected === doc.id ? selectedLink : undefined}
                      to={{ search: search.toString() }}
                      aria-current={selected === doc.id ? "true" : undefined}
                      className="font-medium hover:text-primary aria-[current=true]:text-primary"
                    >
                      {doc.title}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Chip dot="muted">{doc.doc_type}</Chip>
                  </TableCell>
                  <TableCell>
                    <span>{doc.venue || "—"}</span>{" "}
                    <span className={numeric}>{doc.published_year}</span>
                  </TableCell>
                  <TableCell>
                    <Status value={doc.parse_status} />
                  </TableCell>
                  <TableCell>
                    <Status value={doc.review_status} />
                  </TableCell>
                </TableRow>
              )
            })}
          </KbTable>
        )}
        <PageControls page={page} total={documents.data?.total ?? 0} change={setPage} />
      </section>
      {selected && (
        <>
          <button
            type="button"
            aria-label="关闭文献详情背景"
            className="fixed inset-0 z-30 bg-black/45 xl:hidden"
            onClick={closeDetail}
          />
          <aside
            key={selected}
            ref={detail}
            tabIndex={-1}
            aria-label="文献详情侧栏"
            className="min-w-0 bg-[var(--bg-panel)] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset max-xl:fixed max-xl:inset-y-0 max-xl:right-0 max-xl:z-40 max-xl:w-[min(36rem,100vw)] max-xl:overflow-y-auto max-xl:border-l max-xl:border-border max-xl:shadow-[var(--shadow-modal)] xl:flex xl:h-full xl:min-h-0 xl:flex-col xl:overflow-y-auto"
          >
            <DocumentDetail id={selected} close={closeDetail} />
          </aside>
        </>
      )}
    </div>
  )
}
