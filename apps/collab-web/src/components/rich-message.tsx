import { useEffect, useState } from "react"
import katex from "katex"
import "katex/dist/katex.min.css"

const fence = /^```([^\s`]*)[^\S\n]*\n([\s\S]*?)(?:(^```[^\S\n]*(?=\n|$))|(?![\s\S]))/gm
const math = /(\$\$[\s\S]+?\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$)/g

let highlighter: Promise<typeof import("./syntax-highlighter")> | undefined

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [highlight, setHighlight] = useState<{ code: string; language: string; html: string }>()
  useEffect(() => {
    if (!language) return
    let active = true
    const timer = setTimeout(() => {
      highlighter ??= import("./syntax-highlighter")
      void highlighter
        .then(({ highlightCode }) => highlightCode(code, language))
        .then((html) => {
          if (active && html) setHighlight({ code, language, html })
        })
        .catch(() => {
          // The plain-text code stays readable if a grammar or worker is unavailable.
        })
    }, 100)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [code, language])

  return (
    <div className="collab-code font-mono text-[13px] leading-5">
      {highlight?.code === code && highlight.language === language ? (
        <div dangerouslySetInnerHTML={{ __html: highlight.html }} />
      ) : (
        <pre className="overflow-x-auto rounded-md bg-[var(--bg-subtle)] p-3">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

function MathText({ value }: { value: string }) {
  return (
    <div className="whitespace-pre-wrap break-words">
      {value.split(math).map((part, index) => {
        if (index % 2 === 0) return part
        const displayMode = part.startsWith("$$")
        const size = displayMode ? 2 : 1
        const html = katex.renderToString(part.slice(size, -size), {
          displayMode,
          throwOnError: false,
          strict: "ignore",
          trust: false,
        })
        return (
          <span
            className={displayMode ? "block overflow-x-auto" : undefined}
            key={index}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )
      })}
    </div>
  )
}

export function RichMessage({ text }: { text: string }) {
  const blocks = []
  let offset = 0
  for (const match of text.matchAll(fence)) {
    if (match.index > offset)
      blocks.push(<MathText key={offset} value={text.slice(offset, match.index)} />)
    blocks.push(
      <CodeBlock
        key={`code-${match.index}`}
        code={match[2].replace(/\n$/, "")}
        language={match[3] ? match[1] : ""}
      />,
    )
    offset = match.index + match[0].length
  }
  if (offset < text.length) blocks.push(<MathText key={offset} value={text.slice(offset)} />)
  return <div className="min-w-0 space-y-2 text-[14px] leading-[21px]">{blocks}</div>
}
