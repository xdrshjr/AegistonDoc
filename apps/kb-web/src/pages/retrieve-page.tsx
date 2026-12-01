import { useCallback, useEffect, useRef, useState } from "react"
import { TabsContent } from "@workspace/ui/components/tabs"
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
  const returnFocus = useRef<HTMLElement | null>(null)

  const locate = useCallback((next?: ProvenanceSource) => {
    if (next && document.activeElement instanceof HTMLElement) {
      returnFocus.current = document.activeElement
    }
    setSource(next)
  }, [])

  const closePreview = useCallback(() => {
    setSource(undefined)
    const trigger = returnFocus.current
    returnFocus.current = null
    if (trigger?.isConnected) trigger.focus()
  }, [])

  useEffect(() => {
    if (source) preview.current?.focus()
  }, [source])

  useEffect(() => {
    if (!source) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault()
        closePreview()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [source, closePreview])

  return (
    <Segments
      items={tabs}
      value={tab}
      change={(next) => {
        setTab(next)
        setSource(undefined)
        returnFocus.current = null
      }}
      variant="topbar"
    >
      <div className="flex flex-col xl:flex-row">
        <div className="min-w-0 flex-1">
          <TabsContent value={tabs[0]} className="mt-0 focus-visible:ring-inset">
            <RetrieveSearch locate={locate} />
          </TabsContent>
          <TabsContent value={tabs[1]} className="mt-0 focus-visible:ring-inset">
            <RetrieveQa locate={locate} />
          </TabsContent>
          <TabsContent value={tabs[2]} className="mt-0 focus-visible:ring-inset">
            <RetrieveClaims locate={locate} />
          </TabsContent>
        </div>
        {source && (
          <>
            <button
              type="button"
              aria-label="关闭证据预览背景"
              className="fixed inset-0 z-30 bg-black/45 xl:hidden"
              onClick={closePreview}
            />
            <aside
              ref={preview}
              tabIndex={-1}
              aria-label="检索证据预览"
              className="min-w-0 border-border bg-[var(--bg-panel)] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset max-xl:fixed max-xl:inset-y-0 max-xl:right-0 max-xl:z-40 max-xl:w-[min(348px,100vw)] max-xl:overflow-y-auto max-xl:border-l max-xl:shadow-[var(--shadow-modal)] xl:sticky xl:top-0 xl:w-[348px] xl:shrink-0 xl:self-start xl:border-l"
            >
              <div className="flex justify-end border-b border-[var(--line-subtle)] px-4 py-1.5">
                <Action onClick={closePreview}>关闭预览</Action>
              </div>
              <RetrieveProvenance source={source} />
            </aside>
          </>
        )}
      </div>
    </Segments>
  )
}
