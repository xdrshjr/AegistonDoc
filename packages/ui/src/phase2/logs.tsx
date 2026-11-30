import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { AuditInfo, ErrorInfo } from "@workspace/api-client/kb"
import { Input } from "../components/input"
import { ListGroupHeader, ListRow } from "../components/table"
import { Action, Chip, Modal, PageControls, QueryStatus, useDomain } from "./common"

export function Logs({ audit }: { audit: boolean }) {
  const { sdk, options, domain } = useDomain(),
    [filters, setFilters] = useState<Record<string, string>>({}),
    [page, setPage] = useState(1),
    [detail, setDetail] = useState<AuditInfo | ErrorInfo | null>(null)
  const activeFilters = Object.entries(filters).filter(([, v]) => v)
  const hasFilters = activeFilters.length > 0
  const query = {
    ...Object.fromEntries(activeFilters),
    page,
    page_size: 20,
  }
  const audits = useQuery({
    queryKey: ["audit", domain, query],
    enabled: audit,
    queryFn: async () => (await sdk.listAuditLogs({ ...options, query })).data,
  })
  const errors = useQuery({
    queryKey: ["errors", domain, query],
    enabled: !audit,
    queryFn: async () => (await sdk.listErrorLogs({ ...options, query })).data,
  })
  const list = audit ? audits : errors
  const detailErrorSummary = detail && "details" in detail ? detail.details.error_summary : null
  function clearFilters() {
    setFilters({})
    setPage(1)
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        {(audit ? ["action", "actor_type", "trace_id"] : ["q", "service", "trace_id"]).map(
          (key) => (
            <Input
              key={key}
              aria-label={key}
              placeholder={key === "q" ? "PGroonga 全文检索…" : key}
              className="h-8 max-w-52 font-mono text-[13px] leading-[20px]"
              value={filters[key] ?? ""}
              onChange={(e) => {
                setFilters({ ...filters, [key]: e.target.value })
                setPage(1)
              }}
            />
          ),
        )}
        {hasFilters && (
          <Action size="sm" variant="outline" onClick={clearFilters}>
            清除筛选
          </Action>
        )}
      </div>
      <ListGroupHeader>
        {audit ? "操作与计量审计" : "异常堆栈 (PGroonga)"}{" "}
        <span className="font-mono tabular-nums">{list.data?.total}</span>
      </ListGroupHeader>
      <QueryStatus
        pending={list.isPending}
        error={list.error}
        empty={list.data?.items.length === 0}
        onRetry={() => void list.refetch()}
        filtered={hasFilters}
        onResetFilters={clearFilters}
      />
      {audit
        ? audits.data?.items.map((a) => {
            const { model_name: modelName, status, error_summary: errorSummary } = a.details
            return (
              <ListRow
                key={a.id}
                className="flex-wrap gap-3 font-mono text-[13px] leading-[20px] tabular-nums"
              >
                <time className="text-[12px] leading-[18px] text-muted-foreground">
                  {a.created_at}
                </time>
                <Chip>{a.actor_type}</Chip>
                <strong className="font-medium">{a.action}</strong>
                <span>
                  {a.resource_type} {a.resource_id}
                </span>
                {modelName != null && <span>{String(modelName)}</span>}
                {status != null && (
                  <Chip dot={Number(status) >= 400 ? "rose" : "emerald"}>{String(status)}</Chip>
                )}
                <span className="text-[12px] leading-[18px] text-muted-foreground">
                  {["prompt_tokens", "completion_tokens", "total_tokens", "latency_ms"]
                    .filter((k) => a.details[k] != null)
                    .map((k) => k + " " + String(a.details[k]))
                    .join(" · ")}
                </span>
                {typeof errorSummary === "string" && errorSummary && (
                  <span
                    className="max-w-full truncate text-status-danger sm:max-w-80"
                    title={errorSummary}
                  >
                    {errorSummary}
                  </span>
                )}
                <Action onClick={() => setDetail(a)}>{a.trace_id ?? "审计详情"}</Action>
              </ListRow>
            )
          })
        : errors.data?.items.map((e) => (
            <ListRow key={e.id} className="p-0">
              <button
                type="button"
                className="flex min-h-[38px] w-full flex-wrap items-center gap-3 px-4 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
                onClick={() => setDetail(e)}
              >
                <time className="font-mono text-[12px] leading-[18px] text-muted-foreground tabular-nums">
                  {e.created_at}
                </time>
                <Chip mono>{e.service}</Chip>
                <Chip dot="rose">{e.level}</Chip>
                <span className="min-w-0 flex-1 break-words">{e.message}</span>
                <span className="font-mono text-[12px] leading-[18px] text-muted-foreground">
                  {e.trace_id}
                </span>
              </button>
            </ListRow>
          ))}
      <PageControls page={page} total={list.data?.total ?? 0} change={setPage} />
      {detail && (
        <Modal
          title={"details" in detail ? "链路与审计详情" : "堆栈现场"}
          description={detail.trace_id ? `Trace ID: ${detail.trace_id}` : "未关联 trace_id"}
          close={() => setDetail(null)}
        >
          <p className="break-all font-mono text-[13px] leading-[20px]">
            {detail.trace_id ?? "无 trace_id"}
          </p>
          {typeof detailErrorSummary === "string" && detailErrorSummary && (
            <p className="rounded-[6px] bg-status-danger-bg p-3 text-status-danger wrap-anywhere whitespace-pre-wrap">
              {detailErrorSummary}
            </p>
          )}
          <pre className="overflow-auto rounded-[6px] bg-secondary p-3 font-mono text-[13px] leading-[20px] whitespace-pre-wrap">
            {"details" in detail
              ? JSON.stringify(detail.details, null, 2)
              : (detail.stack_trace ?? "未记录堆栈")}
          </pre>
        </Modal>
      )}
    </>
  )
}
