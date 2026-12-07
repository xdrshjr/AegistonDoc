import { useRef, useState } from "react"
import { verifyKbClaims, type VerifyClaimsResponse } from "@workspace/api-client/kb"
import { zVerifyClaimsRequest } from "@workspace/api-client/kb/zod"
import { Input } from "@workspace/ui/components/input"
import { ListGroupHeader, MetricStrip } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Chip, Feedback, Field, useAction } from "@workspace/ui/workbench/common"
import { Metric } from "../components/kb-controls"
import { ToggleField, TopK } from "../components/retrieval-fields"
import { fieldText, numeric, useKbOptions } from "../lib/kb-api"
import { CitationList, ConflictComparisons, type LocateEvidence } from "./retrieve-evidence"

const verdictColors = {
  supported: "emerald",
  contradicted: "rose",
  conflicting_sources: "amber",
  insufficient_evidence: "muted",
} as const
const optionalFields = [
  ["subject_name", "主体"],
  ["object_name", "客体"],
  ["claimed_value", "断言数值"],
  ["claimed_unit", "单位"],
] as const

export function RetrieveClaims({ locate }: { locate: LocateEvidence }) {
  const options = useKbOptions()
  const action = useAction()
  const nextId = useRef(2)
  const [ids, setIds] = useState(["c1"])
  const [result, setResult] = useState<VerifyClaimsResponse>()
  return (
    <>
      <form
        className="space-y-3 border-b border-[var(--line-subtle)] px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void action.run(async () => {
            const claims = ids.map((id) => ({
              claim_id: id,
              text: fieldText(fields, id + ".text").trim(),
              ...Object.fromEntries(
                optionalFields.map(([key]) => [
                  key,
                  fieldText(fields, id + "." + key).trim() || undefined,
                ]),
              ),
            }))
            const body = zVerifyClaimsRequest.parse({
              claims,
              top_k: Number(fields.get("top_k")),
              approved_only: fields.has("approved_only"),
            })
            locate()
            const { data } = await verifyKbClaims({ ...options, body })
            setResult(data)
          })
        }}
      >
        <fieldset disabled={action.busy} className="min-w-0 space-y-3">
          {ids.map((id) => (
            <fieldset
              key={id}
              className="min-w-0 space-y-2 border-b border-[var(--line-subtle)] pb-3"
            >
              <legend className={numeric}>{id}</legend>
              <Field label={"断言文本 " + id}>
                <Textarea rows={2} name={id + ".text"} maxLength={2000} required />
              </Field>
              <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                {optionalFields.map(([key, label]) => (
                  <Field label={label} key={key}>
                    <Input
                      name={id + "." + key}
                      className={key === "claimed_value" ? numeric : undefined}
                    />
                  </Field>
                ))}
              </div>
              <Action
                aria-label={"移除断言 " + id}
                disabled={ids.length === 1}
                onClick={() => setIds(ids.filter((item) => item !== id))}
              >
                移除断言
              </Action>
            </fieldset>
          ))}
          <div className="flex flex-wrap items-end gap-3">
            <Action
              variant="outline"
              disabled={ids.length >= 20}
              onClick={() => setIds([...ids, "c" + nextId.current++])}
            >
              添加断言
            </Action>
            <TopK initial={6} max={20} />
            <div className="self-center">
              <ToggleField name="approved_only" label="仅已审核" />
            </div>
            <Action type="submit" variant="default" size="sm">
              {action.busy ? "正在核验…" : "核验断言"}
            </Action>
          </div>
        </fieldset>
        <Feedback error={action.error} />
      </form>
      {result && (
        <>
          <MetricStrip>
            <Metric label="总延迟">
              <span className={numeric}>{result.latency_ms} ms</span>
            </Metric>
          </MetricStrip>
          {result.results.map((verdict) => (
            <section key={verdict.claim_id} aria-label={"核验结果 " + verdict.claim_id}>
              <ListGroupHeader>
                <span className={numeric}>{verdict.claim_id}</span>
                <Chip dot={verdictColors[verdict.verdict]}>{verdict.verdict}</Chip>
                <span>
                  置信度 <span className={numeric}>{(verdict.confidence * 100).toFixed(1)}%</span>
                </span>
              </ListGroupHeader>
              <div className="space-y-1 px-4 py-2">
                <p className="text-[14px] leading-[21px] font-medium">{verdict.text}</p>
                <p className="text-[14px] leading-[21px] text-[var(--fg-secondary)]">
                  {verdict.explanation}
                </p>
              </div>
              <CitationList
                label="支持引用"
                citations={verdict.supporting_citations}
                locate={locate}
              />
              <CitationList
                label="反驳引用"
                citations={verdict.contradicting_citations}
                locate={locate}
              />
              <ConflictComparisons conflicts={verdict.conflicts} />
            </section>
          ))}
        </>
      )}
    </>
  )
}
