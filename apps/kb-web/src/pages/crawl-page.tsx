import { useState } from "react"
import { Link } from "react-router"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createKbSource,
  deleteKbSource,
  listKbCrawlRuns,
  listKbSources,
  retryKbCrawlRun,
  triggerKbSourceCrawl,
  updateKbSource,
  uploadKbDocuments,
  type BatchUploadResponse,
  type KbSourceInfo,
} from "@workspace/api-client/kb"
import {
  zCreateKbSource,
  zSourceType,
  zUpdateKbSource,
  zUploadKbDocumentsBody,
} from "@workspace/api-client/kb/zod"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import { IconSlot, Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { TabsContent } from "@workspace/ui/components/tabs"
import { Switch } from "@workspace/ui/components/switch"
import {
  ListGroupHeader,
  ListRow,
  MetricStrip,
  TableCell,
  TableRow,
} from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Choices,
  Feedback,
  Field,
  Modal,
  PageControls,
  QueryStatus,
  Segments,
  Select,
  useAction,
} from "@workspace/ui/phase2/common"
import { Filter, FormDialog, KbTable, Metric, Status } from "../components/kb-controls"
import { fieldText, httpUrl, numeric, pageSize, useKbOptions } from "../lib/kb-api"

const sourcesLabel = "采集源"
const runsLabel = "采集任务"
const uploadLabel = "上传文件"
const uploadTypes = ["paper", "datasheet", "standard", "report", "manual"]
const statuses = ["pending", "running", "succeeded", "partial", "failed"]
const cronLimits = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const

function cronValue(input: string) {
  if (!input.trim()) return null
  const fields = input.trim().split(/\s+/)
  const valid =
    fields.length === cronLimits.length &&
    fields.every((field, index) => {
      const [min, max] = cronLimits[index]
      return field.split(",").every((item) => {
        if (!/^(?:(?:\*|\d+-\d+)(?:\/\d+)?|\d+)$/.test(item)) return false
        const [range, step = "1"] = item.split("/")
        if (range === "*") return Number(step) > 0
        const [start, end = start] = range.split("-").map(Number)
        return min <= start && start <= end && end <= max && Number(step) > 0
      })
    })
  if (!valid) throw new Error("Cron 表达式应为有效的五段 UTC 调度表达式，例如 0 3 * * *")
  return fields.join(" ")
}

function SourceForm({
  source,
  close,
  refresh,
}: {
  source?: KbSourceInfo
  close: () => void
  refresh: () => Promise<void>
}) {
  const options = useKbOptions()
  return (
    <FormDialog
      title={source ? "编辑采集源" : "新建采集源"}
      close={close}
      save={async (fields) => {
        let config: unknown
        try {
          config = JSON.parse(fieldText(fields, "config"))
        } catch {
          throw new Error("采集配置必须是有效的 JSON 对象")
        }
        if (typeof config !== "object" || config === null || Array.isArray(config)) {
          throw new Error("采集配置必须是 JSON 对象")
        }
        const base_url = fieldText(fields, "base_url").trim()
        if (base_url) httpUrl(base_url, "基础 URL 必须是有效的 http 或 https 链接")
        const values = {
          base_url,
          config,
          cron_expr: cronValue(fieldText(fields, "cron_expr")),
          rate_limit_rpm: Number(fields.get("rate_limit_rpm")),
        }
        if (source) {
          const body = zUpdateKbSource.parse(values)
          await updateKbSource({ ...options, path: { source_id: source.id }, body })
        } else {
          const body = zCreateKbSource.parse({
            ...values,
            name: fieldText(fields, "name").trim(),
            source_type: fields.get("source_type"),
          })
          await createKbSource({ ...options, body })
        }
        await refresh()
      }}
    >
      <Field label="采集源名称">
        <Input
          name="name"
          required
          maxLength={128}
          readOnly={!!source}
          defaultValue={source?.name}
        />
      </Field>
      <Field label="采集源类型">
        <Select
          name="source_type"
          disabled={!!source}
          defaultValue={source?.source_type ?? "openalex"}
        >
          <Choices
            items={zSourceType.options.filter(
              (item) => item !== "batch_upload" || source?.source_type === item,
            )}
          />
        </Select>
      </Field>
      <Field label="基础 URL">
        <Input name="base_url" type="url" maxLength={512} defaultValue={source?.base_url} />
      </Field>
      <Field label="Cron 表达式（UTC）">
        <Input
          name="cron_expr"
          className={numeric}
          maxLength={64}
          placeholder="0 3 * * *"
          defaultValue={source?.cron_expr ?? ""}
        />
      </Field>
      <Field label="速率限制（RPM）">
        <Input
          name="rate_limit_rpm"
          className={numeric}
          type="number"
          required
          min={1}
          max={6000}
          defaultValue={source?.rate_limit_rpm ?? 30}
        />
      </Field>
      <Field label="采集配置（JSON）">
        <Textarea
          name="config"
          className={numeric}
          required
          defaultValue={JSON.stringify(source?.config ?? {}, null, 2)}
        />
      </Field>
    </FormDialog>
  )
}

function Sources({ showRuns }: { showRuns: () => void }) {
  const options = useKbOptions()
  const cache = useQueryClient()
  const action = useAction()
  const [page, setPage] = useState(1)
  const [editing, setEditing] = useState<KbSourceInfo | "new">()
  const [deleting, setDeleting] = useState<KbSourceInfo>()
  const key = ["kb", "sources"]
  const sources = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const items: KbSourceInfo[] = []
      const page_size = 200
      for (let current = 1; ; current++) {
        const { data } = await listKbSources({
          ...options,
          signal,
          query: { page: current, page_size },
        })
        items.push(...data.items)
        if (current * page_size >= data.total || data.items.length === 0) return items
      }
    },
  })
  const refresh = () => cache.invalidateQueries({ queryKey: key })
  const refreshRuns = () => cache.invalidateQueries({ queryKey: ["kb", "crawl-runs"] })
  const total = sources.data?.length ?? 0
  const currentPage = Math.min(page, Math.max(1, Math.ceil(total / pageSize)))
  return (
    <>
      <MetricStrip>
        <Metric label="数据源总数">{sources.data ? total : "—"}</Metric>
        <Metric label="已启用调度">
          {sources.data?.filter((source) => source.enabled && source.cron_expr).length ?? "—"}
        </Metric>
        <Metric label="支持协议">OpenAlex / arXiv / Crossref / AMiner / Crawlee</Metric>
      </MetricStrip>
      <ListGroupHeader>
        采集源
        <Action
          className="ml-auto"
          variant="default"
          disabled={action.busy}
          onClick={() => setEditing("new")}
        >
          <Icons.Plus /> 新建采集源
        </Action>
      </ListGroupHeader>
      <Feedback error={action.error} />
      <QueryStatus
        pending={sources.isPending}
        error={sources.error}
        empty={sources.data?.length === 0}
        onRetry={() => void sources.refetch()}
      />
      {!!total && (
        <KbTable
          label="采集源"
          columns={[
            "名称",
            "类型",
            "Cron（UTC）",
            { label: "RPM", numeric: true },
            "上次运行",
            "启用",
            "操作",
          ]}
        >
          {sources.data
            ?.slice((currentPage - 1) * pageSize, currentPage * pageSize)
            .map((source) => (
              <TableRow key={source.id}>
                <TableCell className="font-medium">{source.name}</TableCell>
                <TableCell>
                  <Chip dot="accent">{source.source_type}</Chip>
                </TableCell>
                <TableCell className={numeric}>{source.cron_expr ?? "—"}</TableCell>
                <TableCell className={`text-right ${numeric}`}>{source.rate_limit_rpm}</TableCell>
                <TableCell className={numeric}>{source.last_run_at ?? "—"}</TableCell>
                <TableCell>
                  <Switch
                    aria-label={source.name + " 启用"}
                    checked={source.enabled}
                    disabled={action.busy}
                    onCheckedChange={(enabled) =>
                      void action.run(async () => {
                        await updateKbSource({
                          ...options,
                          path: { source_id: source.id },
                          body: zUpdateKbSource.parse({ enabled }),
                        })
                        await refresh()
                      })
                    }
                  />
                </TableCell>
                <TableCell>
                  <div className="flex gap-1">
                    <Action
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await triggerKbSourceCrawl({ ...options, path: { source_id: source.id } })
                          await Promise.all([refresh(), refreshRuns()])
                          showRuns()
                        })
                      }
                    >
                      立即触发
                    </Action>
                    <Action disabled={action.busy} onClick={() => setEditing(source)}>
                      编辑
                    </Action>
                    <Action disabled={action.busy} onClick={() => setDeleting(source)}>
                      删除
                    </Action>
                  </div>
                </TableCell>
              </TableRow>
            ))}
        </KbTable>
      )}
      <PageControls page={currentPage} total={total} change={setPage} />
      {editing && (
        <SourceForm
          source={editing === "new" ? undefined : editing}
          close={() => setEditing(undefined)}
          refresh={refresh}
        />
      )}
      {deleting && (
        <FormDialog
          title="删除采集源"
          description="此操作不可撤销。删除后该采集源及其调度配置将被永久移除。"
          submit="确认删除"
          destructive
          close={() => setDeleting(undefined)}
          save={async () => {
            await deleteKbSource({ ...options, path: { source_id: deleting.id } })
            await Promise.all([refresh(), refreshRuns()])
          }}
        >
          <p>确认删除采集源「{deleting.name}」？</p>
        </FormDialog>
      )}
    </>
  )
}

function Runs() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const action = useAction()
  const [status, setStatus] = useState<string>()
  const [page, setPage] = useState(1)
  const query = { status, page, page_size: pageSize }
  const runs = useQuery({
    queryKey: ["kb", "crawl-runs", query],
    queryFn: async ({ signal }) => (await listKbCrawlRuns({ ...options, signal, query })).data,
  })
  function clearFilters() {
    setStatus(undefined)
    setPage(1)
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        <Filter
          label="任务状态"
          items={statuses}
          value={status}
          change={(value) => {
            setStatus(value)
            setPage(1)
          }}
        />
        {status && (
          <Action size="sm" variant="outline" onClick={clearFilters}>
            清除筛选
          </Action>
        )}
        <Action
          size="sm"
          variant="surface"
          disabled={runs.isFetching}
          onClick={() => void runs.refetch()}
        >
          <Icons.Refresh /> 刷新
        </Action>
      </div>
      <Feedback error={action.error} />
      <QueryStatus
        pending={runs.isPending}
        error={runs.error}
        empty={runs.data?.items.length === 0}
        onRetry={() => void runs.refetch()}
        filtered={Boolean(status)}
        onResetFilters={clearFilters}
      />
      {!!runs.data?.items.length && (
        <KbTable
          label="采集任务"
          columns={[
            "状态",
            "触发方式",
            "Celery Task ID",
            { label: "抓取", numeric: true },
            { label: "入库", numeric: true },
            { label: "去重", numeric: true },
            { label: "失败", numeric: true },
            "开始时间",
            "完成时间",
            "错误摘要",
            "操作",
          ]}
        >
          {runs.data.items.map((run) => (
            <TableRow key={run.id}>
              <TableCell>
                <Status value={run.status} />
              </TableCell>
              <TableCell>
                <Chip dot="muted">{run.trigger_type}</Chip>
              </TableCell>
              <TableCell className={numeric}>{run.celery_task_id ?? "—"}</TableCell>
              <TableCell className={`text-right ${numeric}`}>{run.fetched_count}</TableCell>
              <TableCell className={`text-right ${numeric}`}>{run.ingested_count}</TableCell>
              <TableCell className={`text-right ${numeric}`}>{run.deduped_count}</TableCell>
              <TableCell className={`text-right ${numeric}`}>{run.failed_count}</TableCell>
              <TableCell className={numeric}>{run.started_at ?? "—"}</TableCell>
              <TableCell className={numeric}>{run.finished_at ?? "—"}</TableCell>
              <TableCell className="min-w-36 whitespace-pre-wrap">
                {run.error_message ?? "—"}
              </TableCell>
              <TableCell>
                {run.source_id && (run.status === "failed" || run.status === "partial") && (
                  <Action
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        await retryKbCrawlRun({ ...options, path: { run_id: run.id } })
                        await Promise.all([
                          cache.invalidateQueries({ queryKey: ["kb", "crawl-runs"] }),
                          cache.invalidateQueries({ queryKey: ["kb", "sources"] }),
                        ])
                      })
                    }
                  >
                    重跑任务
                  </Action>
                )}
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      <PageControls page={page} total={runs.data?.total ?? 0} change={setPage} />
    </>
  )
}

function UploadDialog({
  close,
  onUploaded,
}: {
  close: () => void
  onUploaded: (result: BatchUploadResponse) => void
}) {
  const options = useKbOptions()
  const action = useAction()
  const [files, setFiles] = useState<File[]>([])
  return (
    <Modal
      title={uploadLabel}
      close={() => {
        if (!action.busy) close()
      }}
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void action.run(async () => {
            if (!files.length || files.some((file) => !/\.(pdf|zip|md|txt)$/i.test(file.name))) {
              throw new Error("请选择 PDF、ZIP、Markdown 或文本文件")
            }
            // The generated Zod schema models binary parts as strings. Axios requires File parts.
            const metadata = zUploadKbDocumentsBody.omit({ files: true }).parse({
              doc_type: fields.get("doc_type"),
              venue: fieldText(fields, "venue").trim(),
              published_year: fields.get("published_year")
                ? Number(fields.get("published_year"))
                : undefined,
            })
            const { data } = await uploadKbDocuments({ ...options, body: { ...metadata, files } })
            onUploaded(data)
          })
        }}
      >
        <fieldset disabled={action.busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="批量上传文件">
              <Input
                className="file:mr-2 file:text-foreground"
                type="file"
                name="files"
                accept=".pdf,.zip,.md,.txt"
                multiple
                required
                onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
              />
            </Field>
          </div>
          <Field label="文献类型">
            <Select name="doc_type">
              <Choices items={uploadTypes} />
            </Select>
          </Field>
          <Field label="发表年份">
            <Input name="published_year" type="number" className={numeric} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="刊物 / 来源">
              <Input name="venue" maxLength={256} />
            </Field>
          </div>
        </fieldset>
        <Feedback error={action.error} />
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={action.busy}>
            <IconSlot>
              <Icons.Upload />
            </IconSlot>
            {action.busy ? "正在上传…" : "开始上传"}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function UploadResult({ result, dismiss }: { result: BatchUploadResponse; dismiss: () => void }) {
  return (
    <section aria-label="本次上传结果" aria-live="polite">
      <ListGroupHeader>
        本次上传结果
        <Action className="ml-auto" onClick={dismiss}>
          收起
        </Action>
      </ListGroupHeader>
      <MetricStrip>
        <Metric label="抓取数">{result.fetched_count}</Metric>
        <Metric label="新增入库数">{result.ingested_count}</Metric>
        <Metric label="SHA-256 / MinHash 去重数">{result.deduped_count}</Metric>
        <Metric label="失败数">{result.failed_count}</Metric>
      </MetricStrip>
      {result.errors.length > 0 && (
        <ul aria-label="错误明细" className="space-y-1 px-4 py-3 text-destructive">
          {result.errors.map((error, index) => (
            <li key={index}>{error}</li>
          ))}
        </ul>
      )}
      {result.documents.map((doc) => (
        <ListRow key={doc.id}>
          <Link
            className="flex items-center gap-2 font-medium hover:text-primary"
            to={"/review?document=" + encodeURIComponent(doc.id)}
          >
            <Icons.Doc /> {doc.title} <Icons.ChevronRight />
          </Link>
          <Status value={doc.parse_status} />
        </ListRow>
      ))}
    </section>
  )
}

export function CrawlPage() {
  const admin = useAuthClient().store((state) => state.user?.sys_role === "kb_admin")
  const cache = useQueryClient()
  const [selected, setSelected] = useState(runsLabel)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [result, setResult] = useState<BatchUploadResponse>()
  const section = admin ? selected : runsLabel

  function completeUpload(upload: BatchUploadResponse) {
    setResult(upload)
    setUploadOpen(false)
    void cache.invalidateQueries({ queryKey: ["kb", "documents"] })
    if (admin) void cache.invalidateQueries({ queryKey: ["kb", "crawl-runs"] })
  }

  return (
    <section aria-label="采集与上传">
      {section === runsLabel && (
        <TopbarContent
          actions={
            <Button size="sm" onClick={() => setUploadOpen(true)}>
              <IconSlot>
                <Icons.Upload />
              </IconSlot>
              {uploadLabel}
            </Button>
          }
        />
      )}
      <Segments
        items={admin ? [runsLabel, sourcesLabel] : [runsLabel]}
        value={section}
        change={setSelected}
        variant="topbar"
      >
        <TabsContent value={runsLabel} className="mt-0 focus-visible:ring-inset">
          {result && <UploadResult result={result} dismiss={() => setResult(undefined)} />}
          {admin && <Runs />}
          {!admin && !result && (
            <p className="px-4 py-4 text-[13px] leading-[20px] text-muted-foreground">
              点击右上角「上传文件」导入 PDF、ZIP、Markdown 或文本文件。
            </p>
          )}
        </TabsContent>
        {admin && (
          <TabsContent value={sourcesLabel} className="mt-0 focus-visible:ring-inset">
            <Sources showRuns={() => setSelected(runsLabel)} />
          </TabsContent>
        )}
      </Segments>
      {uploadOpen && (
        <UploadDialog close={() => setUploadOpen(false)} onUploaded={completeUpload} />
      )}
    </section>
  )
}
