import { useState, type FormEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { retrieveKb, type RetrieveResponse } from "@workspace/api-client/kb"
import { zDocType, zRetrieveRequest } from "@workspace/api-client/kb/zod"
import { Input } from "@workspace/ui/components/input"
import { ListGroupHeader, MetricStrip } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Chip, Feedback, Field, useAction } from "@workspace/ui/workbench/common"
import { Formula } from "../components/formula"
import { Metric, Status } from "../components/kb-controls"
import { ChannelToggles, channelNames, ToggleField, TopK } from "../components/retrieval-fields"
import { fieldText, formatBbox, numeric, useKbOptions } from "../lib/kb-api"
import { ConflictComparisons, reviewLink, type LocateEvidence } from "./retrieve-evidence"

function TypeFilters({
  label,
  name,
  items,
}: {
  label: string
  name: string
  items: readonly string[]
}) {
  return (
    <fieldset className="flex flex-wrap gap-x-3 gap-y-1">
      <legend className="mb-1 text-[13px] leading-[20px] font-medium text-[var(--fg-secondary)]">
        {label}
      </legend>
      {items.map((item) => (
        <label key={item} className="flex items-center gap-1">
          <input type="checkbox" name={name} value={item} className="accent-primary" /> {item}
        </label>
      ))}
    </fieldset>
  )
}

export function retrievalFields(fields: FormData) {
  return {
    query: fieldText(fields, "query").trim(),
    channels: fields.getAll("channels"),
    top_k: Number(fields.get("top_k")),
    max_hops: Number(fields.get("max_hops")),
    use_rerank: fields.has("use_rerank"),
    approved_only: fields.has("approved_only"),
    doc_types: fields.getAll("doc_types"),
    content_types: fields.getAll("content_types"),
  }
}

export function RetrievalForm({
  label,
  button,
  busy,
  error,
  submit,
  children,
}: {
  label: string
  button: string
  busy: boolean
  error: unknown
  submit: (event: FormEvent<HTMLFormElement>) => void
  children?: ReactNode
}) {
  return (
    <form onSubmit={submit} className="space-y-3 border-b border-[var(--line-subtle)] px-4 py-3">
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <Field label={label}>
          <Textarea name="query" aria-label={label} required maxLength={2000} rows={2} />
        </Field>
        <div className="flex flex-wrap items-end gap-3">
          <ChannelToggles />
          <TopK initial={8} max={50} />
          <Field label="图谱最大跳数">
            <Input
              className={"w-20 " + numeric}
              name="max_hops"
              type="number"
              min={1}
              max={3}
              defaultValue={2}
              required
            />
          </Field>
        </div>
        <div className="flex flex-wrap gap-4">
          <ToggleField name="use_rerank" label="精排 (bge-reranker-v2-m3)" defaultChecked />
          <ToggleField name="approved_only" label="仅已审核" />
          {children}
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <TypeFilters label="文献类型" name="doc_types" items={zDocType.options} />
          <TypeFilters
            label="切片类型"
            name="content_types"
            items={["text", "formula", "figure", "table"]}
          />
        </div>
        <Action type="submit" variant="default" size="sm">
          {busy ? "正在请求…" : button}
        </Action>
      </fieldset>
      <Feedback error={error} />
    </form>
  )
}

const scoreNames = { ...channelNames, rrf: "RRF", rerank: "Rerank" }
const scoreKeys = ["keyword", "vector", "graph", "rrf", "rerank"] as const

function SearchResults({ result, locate }: { result: RetrieveResponse; locate: LocateEvidence }) {
  return (
    <>
      <MetricStrip>
        <Metric label="总延迟">
          <span className={numeric}>{result.latency_ms} ms</span>
        </Metric>
        <Metric label="召回切片数">{result.items.length}</Metric>
        <Metric label="精排状态">{result.reranked ? "已精排" : "RRF 粗排"}</Metric>
        <Metric label="冲突数">{result.conflicts.length}</Metric>
      </MetricStrip>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--line-subtle)] px-4 py-2">
        <span>规范化查询 · {result.normalized_query}</span>
        {result.matched_terms.map((term) => (
          <Chip key={term}>{term}</Chip>
        ))}
        {scoreKeys.slice(0, 3).map((channel) => (
          <span className="inline-flex items-center gap-1" key={channel}>
            {scoreNames[channel]}
            {result.channel_latencies_ms[channel] != null && (
              <span className={numeric}>{result.channel_latencies_ms[channel]} ms</span>
            )}
            {result.channel_status[channel] && <Status value={result.channel_status[channel]} />}
          </span>
        ))}
      </div>
      <ConflictComparisons conflicts={result.conflicts} />
      {result.graph_nodes.length > 0 && (
        <section aria-label="AGE 扩展图谱实体">
          <ListGroupHeader>AGE 扩展图谱实体</ListGroupHeader>
          <div className="flex flex-wrap gap-2 px-4 py-2">
            {result.graph_nodes.map((node) => (
              <Link
                key={node.id}
                className="hover:text-primary hover:underline"
                to={"/graph?entity=" + encodeURIComponent(node.name)}
              >
                <Chip>{node.name}</Chip>
              </Link>
            ))}
          </div>
        </section>
      )}
      <section aria-label="召回切片列表">
        <ListGroupHeader>召回切片列表</ListGroupHeader>
        {result.items.length === 0 && (
          <p className="px-4 py-3 text-[var(--fg-secondary)]">未召回切片</p>
        )}
        {result.items.map((item) => (
          <article
            key={item.chunk_id}
            className="space-y-2 border-b border-[var(--line-subtle)] px-4 py-3"
          >
            <h3 className="text-[14px] leading-[21px] font-medium break-words">
              {item.document_title}
            </h3>
            <div className="flex flex-wrap gap-2 text-[12px] leading-[18px] text-[var(--fg-secondary)]">
              <Chip>{item.doc_type}</Chip> {item.venue}
              {item.published_year != null && (
                <span className={numeric}>{item.published_year}</span>
              )}
              {item.section_path}{" "}
              <span className={numeric}>{formatBbox(item.page_no, item.bbox)}</span>
              {item.channels.map((channel) => (
                <Chip key={channel}>{channelNames[channel]}</Chip>
              ))}
            </div>
            <dl
              aria-label="三通道、RRF 与 Rerank 分数"
              className="flex flex-wrap gap-x-3 gap-y-1 text-xs"
            >
              {scoreKeys.map((key) => (
                <div key={key} className="flex gap-1">
                  <dt className="text-[var(--fg-secondary)]">{scoreNames[key]}</dt>
                  <dd className={numeric}>{item.scores[key]?.toFixed(4) ?? "—"}</dd>
                </div>
              ))}
            </dl>
            {item.content_type === "formula" ? (
              <Formula latex={item.latex_content || item.content} />
            ) : (
              <p className="text-[14px] leading-[21px] whitespace-pre-wrap break-words">
                {item.content}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Link className="text-primary hover:underline" to={reviewLink(item.document_id)}>
                原文审核
              </Link>
              <Action
                variant="outline"
                onClick={() =>
                  locate({
                    id: item.chunk_id,
                    documentId: item.document_id,
                    documentTitle: item.document_title,
                    pageNo: item.page_no,
                    activeBbox: item.bbox,
                    allPageBboxes: [],
                    sectionPath: item.section_path,
                  })
                }
              >
                预览页码定位
              </Action>
            </div>
          </article>
        ))}
      </section>
    </>
  )
}

export function RetrieveSearch({ locate }: { locate: LocateEvidence }) {
  const options = useKbOptions()
  const action = useAction()
  const [result, setResult] = useState<RetrieveResponse>()
  return (
    <>
      <RetrievalForm
        label="检索问题"
        button="开始检索"
        busy={action.busy}
        error={action.error}
        submit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void action.run(async () => {
            const body = zRetrieveRequest.parse(retrievalFields(fields))
            locate()
            const { data } = await retrieveKb({ ...options, body })
            setResult(data)
          })
        }}
      />
      {result && <SearchResults result={result} locate={locate} />}
    </>
  )
}
