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
  const query = {
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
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
  return (
    <>
      <div className="flex gap-2 border-b px-5 py-2">
        {(audit ? ["action", "actor_type", "trace_id"] : ["q", "service", "trace_id"]).map(
          (key) => (
            <Input
              key={key}
              aria-label={key}
              placeholder={key === "q" ? "PGroonga 全文检索…" : key}
              className="h-7 max-w-52 font-mono"
              value={filters[key] ?? ""}
              onChange={(e) => {
                setFilters({ ...filters, [key]: e.target.value })
                setPage(1)
              }}
            />
          ),
        )}
      </div>
      <ListGroupHeader>
        {audit ? "操作与计量审计" : "异常堆栈 (PGroonga)"}{" "}
        <span className="font-mono">{list.data?.total}</span>
      </ListGroupHeader>
      <QueryStatus
        pending={list.isPending}
        error={list.error}
        empty={list.data?.items.length === 0}
      />
      {audit
        ? audits.data?.items.map((a) => (
            <ListRow key={a.id} className="min-w-max font-mono tabular-nums">
              <time>{a.created_at}</time>
              <Chip>{a.actor_type}</Chip>
              <strong className="font-medium">{a.action}</strong>
              <span>
                {a.resource_type} {a.resource_id}
              </span>
              <span className="text-muted-foreground">
                {["prompt_tokens", "completion_tokens", "total_tokens", "latency_ms"]
                  .filter((k) => a.details[k] != null)
                  .map((k) => k + " " + String(a.details[k]))
                  .join(" · ")}
              </span>
              <Action onClick={() => setDetail(a)}>{a.trace_id ?? "审计详情"}</Action>
            </ListRow>
          ))
        : errors.data?.items.map((e) => (
            <ListRow key={e.id} className="p-0">
              <button
                className="flex min-h-[38px] w-full items-center gap-4 px-5 text-left"
                onClick={() => setDetail(e)}
              >
                <time className="font-mono tabular-nums">{e.created_at}</time>
                <Chip mono>{e.service}</Chip>
                <Chip dot="rose">{e.level}</Chip>
                <span className="flex-1 truncate">{e.message}</span>
                <span className="font-mono">{e.trace_id}</span>
              </button>
            </ListRow>
          ))}
      <PageControls page={page} total={list.data?.total ?? 0} change={setPage} />
      {detail && (
        <Modal
          title={"details" in detail ? "链路与审计详情" : "堆栈现场"}
          close={() => setDetail(null)}
        >
          <p className="break-all font-mono">{detail.trace_id ?? "无 trace_id"}</p>
          <pre className="overflow-auto rounded-md bg-secondary p-3 font-mono text-xs whitespace-pre-wrap">
            {"details" in detail
              ? JSON.stringify(detail.details, null, 2)
              : (detail.stack_trace ?? "未记录堆栈")}
          </pre>
        </Modal>
      )}
    </>
  )
}
