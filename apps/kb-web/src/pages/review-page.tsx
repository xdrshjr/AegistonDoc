import { useState } from "react"
import { TabsContent } from "@workspace/ui/components/tabs"
import { Segments } from "@workspace/ui/workbench/common"
import { Documents } from "./review-documents"
import { Triples } from "./review-triples"
import { Conflicts, Glossary } from "./review-terms"

const sections = [
  { label: "文献切片", View: Documents },
  { label: "三元组", View: Triples },
  { label: "术语词典", View: Glossary },
  { label: "冲突裁决", View: Conflicts },
]

export function ReviewPage() {
  const [selected, setSelected] = useState(sections[0].label)
  return (
    <section aria-label="知识审核" className="flex h-full min-h-0 flex-col">
      <Segments
        items={sections.map((section) => section.label)}
        value={selected}
        change={setSelected}
        variant="topbar"
        className="flex h-full min-h-0 flex-col"
      >
        {sections.map(({ label, View }) => (
          <TabsContent
            key={label}
            value={label}
            className="mt-0 min-h-0 flex-1 overflow-auto focus-visible:ring-inset"
          >
            <View />
          </TabsContent>
        ))}
      </Segments>
    </section>
  )
}
