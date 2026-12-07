import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  exportKbEvalReport,
  listKbEvalRuns,
  type EvalItemResult,
  type EvalReportExport,
  type EvalRunInfo,
} from "@workspace/api-client/kb"
import { ListGroupHeader, MetricStrip, TableCell, TableRow } from "@workspace/ui/components/table"
import { useTheme } from "@workspace/ui/components/theme-provider"
import {
  Action,
  Chip,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/workbench/common"
import {
  buildEvalMetricChartOption,
  buildEvalTrendChartOption,
  EChart,
  evalMetrics,
} from "../components/eval-charts"
import { GroundedAnswer } from "../components/formula"
import { KbTable, Metric, Status } from "../components/kb-controls"
import { numeric, useKbOptions } from "../lib/kb-api"
import { collectPages } from "../lib/paginated"

export const evalRunsKey = (id: string) => ["kb", "eval", "runs", id] as const
const percentage = (value: number | null) => (value == null ? "—" : (value * 100).toFixed(1) + "%")
const latency = (value: number | null) => (value == null ? "—" : value.toFixed(2) + " ms")
const labels = ["Recall", "Precision", "Faithfulness", "引用可溯源率"]

function downloadReport(report: EvalReportExport, format: "md" | "json") {
  const blob =
    format === "md"
      ? new Blob([report.markdown], { type: "text/markdown;charset=utf-8" })
      : new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = "eval-report-" + report.run_id.slice(0, 8) + "." + format
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function ReportControls({ runId }: { runId: string }) {
  const options = useKbOptions()
  const action = useAction()
  const [preview, setPreview] = useState<string>()
  function exportReport(format: "preview" | "md" | "json") {
    void action.run(async () => {
      const { data } = await exportKbEvalReport({ ...options, path: { run_id: runId } })
      if (format === "preview") setPreview(data.markdown)
      else downloadReport(data, format)
    })
  }
  return (
    <>
      <div className="flex flex-wrap gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        <Action variant="outline" disabled={action.busy} onClick={() => exportReport("preview")}>
          预览 Markdown 报告
        </Action>
        <Action variant="outline" disabled={action.busy} onClick={() => exportReport("md")}>
          下载 Markdown
        </Action>
        <Action variant="outline" disabled={action.busy} onClick={() => exportReport("json")}>
          下载 JSON
        </Action>
      </div>
      <Feedback error={action.error} />
      {preview !== undefined && (
        <Modal
          title="Markdown 报告预览"
          description="评测结果导出的完整 Markdown 报告内容。"
          close={() => setPreview(undefined)}
        >
          <pre
            className={
              "max-h-[65vh] overflow-auto rounded-[6px] bg-secondary p-3 whitespace-pre-wrap break-words text-[13px] leading-[20px] " +
              numeric
            }
          >
            {preview}
          </pre>
        </Modal>
      )}
    </>
  )
}

function EvalRunDetails({ run }: { run: EvalRunInfo }) {
  const [item, setItem] = useState<EvalItemResult>()
  return (
    <>
      <ListGroupHeader>逐题评测明细</ListGroupHeader>
      {run.item_results.length === 0 ? (
        <QueryStatus pending={false} error={null} empty />
      ) : (
        <KbTable
          label="逐题评测明细"
          columns={[
            "问题",
            "标签",
            { label: labels[0], numeric: true },
            { label: labels[1], numeric: true },
            { label: labels[2], numeric: true },
            { label: labels[3], numeric: true },
            { label: "冲突数", numeric: true },
            { label: "延迟 (ms)", numeric: true },
            "合成模式",
            "操作",
          ]}
        >
          {run.item_results.map((result) => (
            <TableRow key={result.item_id}>
              <TableCell className="min-w-48 whitespace-normal">{result.question}</TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {result.tags?.map((tag) => (
                    <Chip key={tag}>{tag}</Chip>
                  ))}
                </div>
              </TableCell>
              {evalMetrics.slice(0, 3).map(([key]) => (
                <TableCell key={key} className={`text-right ${numeric}`}>
                  {percentage(result[key])}
                </TableCell>
              ))}
              <TableCell className={`text-right ${numeric}`}>
                {percentage(result.citation_traceability)} · {result.traceable_citation_count}/
                {result.citation_count}
              </TableCell>
              <TableCell className={`text-right ${numeric}`}>{result.conflict_count}</TableCell>
              <TableCell className={`text-right ${numeric}`}>
                {latency(result.latency_ms)}
              </TableCell>
              <TableCell>
                <Chip>{result.synthesized_by}</Chip>
              </TableCell>
              <TableCell>
                <Action className="text-primary" onClick={() => setItem(result)}>
                  查看回答明细
                </Action>
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      {item && (
        <Modal title="回答明细" close={() => setItem(undefined)}>
          <p className="font-medium">{item.question}</p>
          <GroundedAnswer answer={item.answer} />
          <p className="text-[var(--fg-secondary)]">
            召回文献 <span className={numeric}>{item.retrieved_doc_ids.length}</span> · 命中预期文献{" "}
            <span className={numeric}>{item.matched_expected_doc_ids.length}</span>
          </p>
        </Modal>
      )}
    </>
  )
}

function EvalCharts({ run, history }: { run: EvalRunInfo; history: readonly EvalRunInfo[] }) {
  const { dark } = useTheme()
  const metrics = useMemo(() => buildEvalMetricChartOption(run, dark), [run, dark])
  const trend = useMemo(() => buildEvalTrendChartOption(history, dark), [history, dark])
  return (
    <div className="grid divide-y divide-[var(--line-subtle)] border-b border-[var(--line-subtle)] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
      <EChart className="min-w-0" label="核心量化指标分布" option={metrics} />
      <EChart className="min-w-0" label="历史评测趋势与延迟" option={trend} />
    </div>
  )
}

export function EvalDashboard({
  datasetId,
  initialRunId,
}: {
  datasetId: string
  initialRunId?: string
}) {
  const options = useKbOptions()
  const [selected, select] = useState(initialRunId)
  const runs = useQuery({
    queryKey: evalRunsKey(datasetId),
    queryFn: ({ signal }) =>
      collectPages(
        async (page, page_size) =>
          (
            await listKbEvalRuns({
              ...options,
              signal,
              query: { dataset_id: datasetId, page, page_size },
            })
          ).data,
      ),
    refetchInterval: (query) =>
      query.state.data?.some((run) => run.status === "running") ? 5000 : false,
  })
  const run = runs.data?.find((item) => item.id === selected) ?? runs.data?.[0]
  return (
    <>
      <QueryStatus
        pending={runs.isPending}
        error={runs.error}
        empty={!run}
        onRetry={() => void runs.refetch()}
      />
      {run && runs.data && (
        <>
          <div className="border-b border-[var(--line-subtle)] px-4 py-2">
            <div className="w-fit">
              <Field label="历史评测">
                <Select
                  aria-label="历史评测"
                  className="h-8"
                  value={run.id}
                  onChange={(event) => select(event.target.value)}
                >
                  {runs.data.map((item) => (
                    <option key={item.id} value={item.id}>
                      {new Date(item.created_at).toLocaleString()} · {item.status} ·{" "}
                      {item.id.slice(0, 8)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </div>
          <MetricStrip>
            {evalMetrics.map(([key], index) => (
              <Metric key={key} label={labels[index]}>
                <span className={numeric}>{percentage(run[key])}</span>
              </Metric>
            ))}
            <Metric label="P95 延迟 (ms)">
              <span className={numeric}>{latency(run.p95_latency_ms)}</span>
            </Metric>
            <Metric label="评测状态">
              <Status value={run.status} />
            </Metric>
          </MetricStrip>
          <ReportControls key={"report:" + run.id} runId={run.id} />
          <EvalCharts run={run} history={runs.data} />
          <EvalRunDetails key={"details:" + run.id} run={run} />
        </>
      )}
    </>
  )
}
