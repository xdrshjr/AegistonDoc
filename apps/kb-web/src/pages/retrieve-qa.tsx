import { useState } from "react"
import { askKbQuestion, type QaResponse } from "@workspace/api-client/kb"
import { zQaRequest } from "@workspace/api-client/kb/zod"
import { ListGroupHeader, MetricStrip } from "@workspace/ui/components/table"
import { Chip, useAction } from "@workspace/ui/workbench/common"
import { GroundedAnswer } from "../components/formula"
import { Metric } from "../components/kb-controls"
import { ToggleField } from "../components/retrieval-fields"
import { numeric, useKbOptions } from "../lib/kb-api"
import { CitationList, ConflictComparisons, type LocateEvidence } from "./retrieve-evidence"
import { RetrievalForm, retrievalFields } from "./retrieve-search"

export function RetrieveQa({ locate }: { locate: LocateEvidence }) {
  const options = useKbOptions()
  const action = useAction()
  const [result, setResult] = useState<QaResponse>()
  return (
    <>
      <RetrievalForm
        label="问答问题"
        button="生成答案"
        busy={action.busy}
        error={action.error}
        submit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void action.run(async () => {
            const body = zQaRequest.parse({
              ...retrievalFields(fields),
              include_conflicts: fields.has("include_conflicts"),
            })
            locate()
            const { data } = await askKbQuestion({ ...options, body })
            setResult(data)
          })
        }}
      >
        <ToggleField name="include_conflicts" label="包含冲突" defaultChecked />
      </RetrievalForm>
      {result && (
        <>
          <MetricStrip>
            <Metric label="合成模式">
              <Chip dot={result.synthesized_by === "llm" ? "emerald" : "amber"}>
                {result.synthesized_by}
              </Chip>
            </Metric>
            <Metric label="总延迟">
              <span className={numeric}>{result.latency_ms} ms</span>
            </Metric>
          </MetricStrip>
          <section aria-label="溯源回答">
            <ListGroupHeader>溯源回答</ListGroupHeader>
            <div className="px-4 py-3">
              <GroundedAnswer answer={result.answer} />
            </div>
          </section>
          <CitationList label="引用溯源列表" citations={result.citations} locate={locate} />
          <ConflictComparisons conflicts={result.conflicts} />
        </>
      )}
    </>
  )
}
