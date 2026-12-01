import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { AuditInfo, ErrorInfo } from "@workspace/api-client/kb"
import {
  ListGroupHeader,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@workspace/ui/components/table"
import { Input } from "../components/input"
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
  const auditItems = audits.data?.items ?? []
  const errorItems = errors.data?.items ?? []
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
              placeholder={key === "q" ? "搜索异常信息…" : key}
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
        {audit ? "审计日志" : "异常日志"}{" "}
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
      {audit && auditItems.length > 0 && (
        <div className="overflow-x-auto">
          <Table aria-label="审计日志">
            <TableHeader>
              <TableRow>
                {["时间", "主体", "动作", "资源", "模型", "状态", "计量与摘要", "Trace"].map(
                  (label) => (
                    <TableHead key={label} scope="col" className="whitespace-nowrap">
                      {label}
                    </TableHead>
                  ),
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {auditItems.map((a) => {
                const {
                  model_name: rawModelName,
                  status,
                  error_summary: rawErrorSummary,
                } = a.details
                const modelName = rawModelName == null ? "" : String(rawModelName)
                const errorSummary = typeof rawErrorSummary === "string" ? rawErrorSummary : ""
                const metrics = ["prompt_tokens", "completion_tokens", "total_tokens", "latency_ms"]
                  .filter((key) => a.details[key] != null)
                  .map((key) => key + " " + String(a.details[key]))
                  .join(" · ")
                return (
                  <TableRow key={a.id}>
                    <TableCell>
                      <time className="whitespace-nowrap font-mono text-[12px] leading-[18px] text-muted-foreground tabular-nums">
                        {a.created_at}
                      </time>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Chip>{a.actor_type}</Chip>
                    </TableCell>
                    <TableCell>
                      <strong className="whitespace-nowrap font-mono text-[13px] leading-[20px] font-medium">
                        {a.action}
                      </strong>
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-[13px] leading-[20px]">
                      {[a.resource_type, a.resource_id].filter(Boolean).join(" ") || "—"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-[13px] leading-[20px]">
                      {modelName || <span className="text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell>
                      {status != null ? (
                        <Chip dot={Number(status) >= 400 ? "rose" : "emerald"}>
                          {String(status)}
                        </Chip>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {metrics && (
                        <span className="block whitespace-nowrap font-mono text-[12px] leading-[18px] text-muted-foreground tabular-nums">
                          {metrics}
                        </span>
                      )}
                      {errorSummary && (
                        <span
                          className="block max-w-80 truncate text-status-danger"
                          title={errorSummary}
                        >
                          {errorSummary}
                        </span>
                      )}
                      {!metrics && !errorSummary && (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Action className="whitespace-nowrap font-mono" onClick={() => setDetail(a)}>
                        {a.trace_id ?? "审计详情"}
                      </Action>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {!audit && errorItems.length > 0 && (
        <div className="overflow-x-auto">
          <Table aria-label="异常日志">
            <TableHeader>
              <TableRow>
                {["时间", "服务", "级别", "异常摘要", "Trace ID"].map((label) => (
                  <TableHead key={label} scope="col" className="whitespace-nowrap">
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {errorItems.map((e) => (
                <TableRow key={e.id}>
                  <TableCell>
                    <time className="whitespace-nowrap font-mono text-[12px] leading-[18px] text-muted-foreground tabular-nums">
                      {e.created_at}
                    </time>
                  </TableCell>
                  <TableCell>
                    <Chip mono>{e.service}</Chip>
                  </TableCell>
                  <TableCell>
                    <Chip dot="rose">{e.level}</Chip>
                  </TableCell>
                  <TableCell className="min-w-52">
                    <button
                      type="button"
                      className="w-full rounded-sm text-left wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                      onClick={() => setDetail(e)}
                    >
                      {e.message}
                    </button>
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-[12px] leading-[18px] text-muted-foreground">
                    {e.trace_id ?? "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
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
