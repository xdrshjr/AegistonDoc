import { useState } from "react"
import { TabsContent } from "@workspace/ui/components/tabs"
import { Segments } from "@workspace/ui/phase2/common"
import { Documents } from "./review-documents"
import { Triples } from "./review-triples"
import { Conflicts, Glossary } from "./review-terms"

const sections = [
  { label: "文献与多模态切片", View: Documents },
  { label: "三元组审核", View: Triples },
  { label: "术语归一化词典", View: Glossary },
  { label: "指标冲突裁决", View: Conflicts },
]

export function ReviewPage() {
  const [selected, setSelected] = useState(sections[0].label)
  return (
    <section aria-label="文献与知识审核">
      <Segments
        items={sections.map((section) => section.label)}
        value={selected}
        change={setSelected}
        variant="topbar"
      >
        {sections.map(({ label, View }) => (
          <TabsContent key={label} value={label} className="mt-0 focus-visible:ring-inset">
            <View />
          </TabsContent>
        ))}
      </Segments>
    </section>
  )
}
