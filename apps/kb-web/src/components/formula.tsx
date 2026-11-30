import { useState } from "react"
import katex from "katex"
import { Action } from "@workspace/ui/phase2/common"

const wrappers = [
  ["$$", "$$"],
  ["\\[", "\\]"],
  ["\\begin{equation}", "\\end{equation}"],
] as const

export function Formula({ latex, displayMode = true }: { latex: string; displayMode?: boolean }) {
  const [showSource, setShowSource] = useState(false)
  const trimmed = latex.trim()
  const wrapper = wrappers.find(
    ([start, end]) =>
      trimmed.length >= start.length + end.length &&
      trimmed.startsWith(start) &&
      trimmed.endsWith(end),
  )
  const normalizedLatex = wrapper
    ? trimmed.slice(wrapper[0].length, -wrapper[1].length).trim()
    : trimmed
  const html = katex.renderToString(normalizedLatex, {
    throwOnError: false,
    displayMode,
    strict: "ignore",
    trust: false,
  })
  return (
    <div>
      <div className="overflow-x-auto font-serif" dangerouslySetInnerHTML={{ __html: html }} />
      <Action aria-expanded={showSource} onClick={() => setShowSource(!showSource)}>
        {showSource ? "隐藏 LaTeX 源码" : "查看 LaTeX 源码"}
      </Action>
      {showSource && (
        <pre className="mt-2 overflow-x-auto bg-[var(--bg-subtle)] p-2 font-mono tabular-nums">
          {latex}
        </pre>
      )}
    </div>
  )
}
