import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react"
import { Marked, marked, type Token } from "marked"
import Markdown, { type Components } from "react-markdown"
import rehypeKatex from "rehype-katex"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import remend from "remend"
import "katex/dist/katex.min.css"

type DisplayMathToken = { type: "displayMath"; raw: string; text: string; closed: boolean }

const mathOpening = /^ {0,3}\$\$(?!\$)/
const mathDelimiter = /(?<![\\$])\$\$(?!\$)/
const mathClosing = /(?<![\\$])\$\$(?!\$)[ \t]*(?=\n|$)/

// Recognize display math before Marked splits its body into paragraphs or other blocks.
const blockLexer = new Marked({
  extensions: [
    {
      name: "displayMath",
      level: "block",
      start(src) {
        const nextLine = /\n {0,3}\$\$(?!\$)/.exec(src)
        if (nextLine) return nextLine.index + 1
      },
      tokenizer(src): DisplayMathToken | undefined {
        const opening = mathOpening.exec(src)
        if (!opening) return
        const content = src.slice(opening[0].length)
        const firstLine = content.split("\n", 1)[0]
        const inlineEnd = mathDelimiter.exec(firstLine)
        if (inlineEnd && firstLine.slice(inlineEnd.index + 2).trim()) return

        const closing = mathClosing.exec(content)
        return {
          type: "displayMath",
          raw: closing ? src.slice(0, opening[0].length + closing.index + closing[0].length) : src,
          text: content.slice(0, closing?.index).replace(/^[ \t]*\n|\n[ \t]*$/g, ""),
          closed: Boolean(closing),
        }
      },
    },
  ],
})

const fenceOpening = /^ {0,3}(`{3,}|~{3,})/
const fenceClosing = /\n {0,3}(`{3,}|~{3,})$/

function lastContentToken(tokens: Token[] | undefined) {
  return tokens?.findLast((token) => token.type !== "space")
}

function endsWithOpenFence(token: Token | undefined): boolean {
  if (token?.type === "list") return endsWithOpenFence(token.items.at(-1))
  if (token?.type === "list_item" || token?.type === "blockquote") {
    return endsWithOpenFence(lastContentToken(token.tokens))
  }
  if (token?.type !== "code") return false

  const opener = fenceOpening.exec(token.raw)?.[1]
  const closer = fenceClosing.exec(token.raw.trimEnd())?.[1]
  return Boolean(opener && !closer?.startsWith(opener))
}

function blockText(token: Token, streaming: boolean) {
  if (token.type === "displayMath") {
    if (token.closed) return `$$\n${token.text}\n$$${token.raw.endsWith("\n") ? "\n" : ""}`
    if (streaming && token.text.trim()) return remend(`$$\n${token.text}\n`)
    return token.raw
  }

  if (streaming && token.type !== "def") {
    return remend(token.raw, { linkMode: "text-only" })
  }
  return token.raw
}

function messageBlocks(text: string, streaming: boolean) {
  const tokens = marked.lexer(text, blockLexer.defaults)
  const tail = lastContentToken(tokens)
  const tailIsOpenFence = endsWithOpenFence(tail)
  const hasReferences = Object.keys(tokens.links).length > 0
  const blocks: { offset: number; text: string; openFence: boolean }[] = []
  let offset = 0
  for (const token of tokens) {
    const openFence = token === tail && tailIsOpenFence
    if (hasReferences || token.type !== "space") {
      // CommonMark renders an open fence through EOF, including any trailing blank lines.
      const source = blockText(token, streaming && token === tail && !openFence)
      blocks.push({
        offset,
        text: hasReferences || openFence ? source : source.replace(/\n+$/, ""),
        openFence: streaming && openFence,
      })
    }
    offset += token.raw.length
  }

  // Definitions are document-wide and can be nested in lists or quotes.
  if (hasReferences) {
    return [
      {
        offset: 0,
        text: blocks.map((block) => block.text).join(""),
        openFence: streaming && tailIsOpenFence,
      },
    ]
  }
  return blocks
}

let highlighter: Promise<typeof import("./syntax-highlighter")> | undefined

function CodeBlock({
  code,
  className,
  language,
}: {
  code: string
  className?: string
  language?: string
}) {
  const [highlight, setHighlight] = useState<{ code: string; language: string; html: string }>()
  useEffect(() => {
    if (!language) return
    let active = true
    const timer = setTimeout(() => {
      highlighter ??= import("./syntax-highlighter")
      void highlighter
        .then(({ highlightCode }) => (active ? highlightCode(code, language) : null))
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
    <div className="collab-code min-w-0 font-mono text-[13px] leading-5">
      {language && highlight?.code === code && highlight.language === language ? (
        <div dangerouslySetInnerHTML={{ __html: highlight.html }} />
      ) : (
        <pre className="overflow-x-auto rounded-md bg-[var(--bg-subtle)] p-3">
          <code className={className}>{code}</code>
        </pre>
      )}
    </div>
  )
}

const katexOptions = { throwOnError: false, strict: "ignore", trust: false } as const
const FenceEnd = createContext(Infinity)

const components: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
  table: ({ node: _node, ...props }) => (
    <div className="max-w-full overflow-x-auto">
      <table {...props} />
    </div>
  ),
  // In react-markdown v10, only block code is wrapped in a pre element.
  pre: function MarkdownCode({ node, children }) {
    const fenceEnd = useContext(FenceEnd)
    if (
      !isValidElement<{ className?: string; children?: ReactNode }>(children) ||
      children.type !== "code"
    ) {
      return <pre>{children}</pre>
    }
    const { className, children: content } = children.props
    const language =
      (node?.position?.end.offset ?? 0) < fenceEnd
        ? /(?:^| )language-(\S+)/.exec(className ?? "")?.[1]
        : undefined
    const code = typeof content === "string" ? content.replace(/\n$/, "") : ""
    return <CodeBlock code={code} className={className} language={language} />
  },
}

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  openFence,
}: {
  text: string
  openFence: boolean
}) {
  // An open fence is the final code node. Ignore blank lines and quote markers after it.
  const fenceEnd = openFence ? text.replace(/[ \t\n>]+$/, "").length : Infinity

  return (
    <FenceEnd value={fenceEnd}>
      <Markdown
        components={components}
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, katexOptions]]}
      >
        {text}
      </Markdown>
    </FenceEnd>
  )
})

const RichMessageContent = memo(function RichMessageContent({
  text,
  streaming,
}: {
  text: string
  streaming: boolean
}) {
  return (
    <div className="collab-rich-message min-w-0 space-y-2 break-words text-[14px] leading-[21px]">
      {messageBlocks(text, streaming).map((block) => (
        <MarkdownBlock key={block.offset} text={block.text} openFence={block.openFence} />
      ))}
    </div>
  )
})

export function RichMessage({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <RichMessageContent text={text} streaming={streaming} />
}
