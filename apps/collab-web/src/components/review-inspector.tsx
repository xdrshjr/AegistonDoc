import { useState } from "react"
import type {
  CanonicalRevision,
  DocOp,
  ReviewDecision,
  ReviewFinding,
} from "@workspace/api-client/collab"
import type { CanonicalDocument } from "@workspace/docx-agent-bridge"
import { Badge } from "@workspace/ui/components/badge"
import { Input } from "@workspace/ui/components/input"
import { Action, Feedback } from "@workspace/ui/workbench/common"
import type { ReviewTarget } from "../lib/use-document-review"
import { CitationCards } from "./agent-inspector"

const dimensions = { language: "语言规范", logic: "逻辑一致", fact: "事实核验" }
const severities: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
  critical: "严重",
  info: "信息",
  warning: "警告",
  error: "错误",
}
const revisions: Record<CanonicalRevision["kind"], string> = {
  insert: "新增",
  delete: "删除",
  replace: "替换",
  moveFrom: "移出",
  moveTo: "移入",
  format: "格式",
  paragraphMark: "段落标记",
  structural: "结构",
}

type ReviewChoice = {
  id: string
  para?: string | null
  target: ReviewTarget
}

function ReviewControls({
  item,
  canDecide,
  busy,
  locate,
  decide,
}: {
  item: ReviewChoice
  canDecide: boolean
  busy: boolean
  locate: (id: string) => void
  decide: (item: ReviewChoice, decision: ReviewDecision["decision"], note: string) => void
}) {
  const [note, setNote] = useState("")
  return (
    <div className="space-y-2">
      {canDecide && (
        <Input
          aria-label="偏好备注（可选）"
          placeholder="偏好备注（可选）"
          value={note}
          maxLength={50000}
          onChange={(event) => setNote(event.target.value)}
        />
      )}
      <div className="flex flex-wrap gap-1">
        <Action disabled={!item.para} onClick={() => item.para && locate(item.para)}>
          定位段落
        </Action>
        {canDecide && (
          <>
            <Action disabled={busy} onClick={() => decide(item, "accept", note)}>
              采纳
            </Action>
            <Action disabled={busy} onClick={() => decide(item, "reject", note)}>
              忽略
            </Action>
          </>
        )}
      </div>
    </div>
  )
}

export function ReviewInspector({
  snapshot,
  findings,
  unapplied,
  decided,
  canDecide,
  busy,
  error,
  unsent,
  canRetry,
  retry,
  locate,
  decide,
}: {
  snapshot?: CanonicalDocument
  findings: ReviewFinding[]
  unapplied: DocOp[]
  decided: ReadonlySet<string>
  canDecide: boolean
  busy: boolean
  error: unknown
  unsent: boolean
  canRetry: boolean
  retry: () => void
  locate: (id: string) => void
  decide: (
    target: ReviewTarget,
    id: string,
    decision: ReviewDecision["decision"],
    note: string,
  ) => void
}) {
  const cards = "space-y-2 border-b border-[var(--line-subtle)] py-3"
  function controls(item: ReviewChoice, allowed = true) {
    return decided.has(item.id) ? (
      <p className="text-xs text-muted-foreground">已处理</p>
    ) : (
      <ReviewControls
        item={item}
        canDecide={canDecide && allowed}
        busy={busy}
        locate={locate}
        decide={(selected, decision, note) => decide(selected.target, selected.id, decision, note)}
      />
    )
  }
  return (
    <section aria-label="审阅修订" className="min-h-0 flex-1 overflow-auto p-3">
      <Feedback error={error} />
      {unsent && (
        <Action disabled={busy || !canRetry} onClick={retry}>
          重试上报审阅决定
        </Action>
      )}
      {!snapshot?.revisions.length &&
        !snapshot?.comments.length &&
        !findings.length &&
        !unapplied.length && (
          <p className="text-[13px] text-muted-foreground">暂无修订、批注或审校结果</p>
        )}
      {snapshot?.revisions.map((revision) => {
        const id = `revision:${revision.kind}:${revision.revision_ids.join(",")}`
        const para = revision.para_ids[0]
        const paragraph = snapshot.paragraphs.find(({ para_id }) => para_id === para)
        const style =
          revision.kind === "insert"
            ? "revision-ins"
            : revision.kind === "delete"
              ? "revision-del"
              : ""
        return (
          <article key={id} aria-label={`${revisions[revision.kind]}修订`} className={cards}>
            <p className="text-[13px]">
              <Badge variant="ghost">{revisions[revision.kind]}</Badge> {revision.author}
            </p>
            {para && <p className="font-mono text-xs text-muted-foreground">{para}</p>}
            {paragraph?.text && (
              <p className={`line-clamp-3 text-[13px] ${style}`}>{paragraph.text}</p>
            )}
            {controls(
              { id, para, target: { kind: "revision", value: revision } },
              Boolean(revision.revision_ids.length),
            )}
          </article>
        )
      })}
      {snapshot?.comments.map((comment) => {
        const id = `comment:${comment.comment_id}`
        return (
          <article key={id} aria-label="文档批注" className={cards}>
            <p className="text-[13px]">
              <Badge variant="ghost">批注</Badge> {comment.author} {comment.resolved && "· 已解决"}
            </p>
            <p className="revision-comment whitespace-pre-wrap text-[13px]">{comment.text}</p>
            {controls(
              {
                id,
                para: comment.start_para_id ?? comment.end_para_id,
                target: { kind: "comment", value: comment },
              },
              !comment.resolved,
            )}
          </article>
        )
      })}
      {unapplied.map((op) => (
        <article key={op.op_id} aria-label="待应用建议" className={cards}>
          <p className="text-[13px] font-medium">
            待应用建议 · <span className="font-mono">{op.para_id}</span>
          </p>
          {"text" in op && <p className="whitespace-pre-wrap text-[13px]">{op.text}</p>}
          {controls({ id: `op:${op.op_id}`, para: op.para_id, target: { kind: "op", value: op } })}
        </article>
      ))}
      {findings.map((finding, index) => {
        const id = `finding:${finding.doc_op?.op_id ?? `${finding.dimension}:${finding.para_id}:${index}:${finding.reason}`}`
        return (
          <article key={id} aria-label={dimensions[finding.dimension]} className={cards}>
            <p className="flex flex-wrap items-center gap-1 text-xs">
              <Badge variant="ghost">{dimensions[finding.dimension]}</Badge>
              <Badge variant="outline">{severities[finding.severity] ?? finding.severity}</Badge>
              <span className="font-mono text-muted-foreground">{finding.para_id}</span>
            </p>
            <p className="text-[13px]">{finding.reason}</p>
            {finding.suggestion && (
              <p className="text-[13px] text-muted-foreground">{finding.suggestion}</p>
            )}
            <CitationCards items={finding.citations ?? []} />
            {controls({
              id,
              para: finding.para_id,
              target: { kind: "finding", value: finding },
            })}
          </article>
        )
      })}
    </section>
  )
}
