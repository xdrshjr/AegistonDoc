import { useEffect, useRef, useState } from "react"
import { SubToolbar } from "@workspace/ui/components/sidebar"
import { Action, Segments } from "@workspace/ui/phase2/common"
import type { ProvenanceSource } from "../components/pdf-provenance-viewer"
import { RetrieveClaims } from "./retrieve-claims"
import { RetrieveProvenance } from "./retrieve-evidence"
import { RetrieveQa } from "./retrieve-qa"
import { RetrieveSearch } from "./retrieve-search"

const tabs = ["混合检索与冲突对比", "溯源问答 (RAG QA)", "学术断言核验"]

export default function RetrievePage() {
  const [tab, setTab] = useState(tabs[0])
  const [source, setSource] = useState<ProvenanceSource>()
  const preview = useRef<HTMLElement>(null)
  useEffect(() => {
    if (source) preview.current?.focus()
  }, [source])
  return (
    <>
      <SubToolbar className="overflow-x-auto whitespace-nowrap">
        <Segments
          items={tabs}
          value={tab}
          change={(next) => {
            setTab(next)
            setSource(undefined)
          }}
        />
      </SubToolbar>
      <div className="flex flex-col xl:flex-row">
        <div className="min-w-0 flex-1">
          {tab === tabs[0] && <RetrieveSearch locate={setSource} />}
          {tab === tabs[1] && <RetrieveQa locate={setSource} />}
          {tab === tabs[2] && <RetrieveClaims locate={setSource} />}
        </div>
        {source && (
          <aside
            ref={preview}
            tabIndex={-1}
            aria-label="检索证据预览"
            className="min-w-0 border-t border-border bg-[var(--bg-panel)] focus:outline-none xl:sticky xl:top-0 xl:w-[400px] xl:shrink-0 xl:self-start xl:border-t-0 xl:border-l"
          >
            <div className="flex justify-end px-3 py-1">
              <Action onClick={() => setSource(undefined)}>关闭预览</Action>
            </div>
            <RetrieveProvenance source={source} />
          </aside>
        )}
      </div>
    </>
  )
}
