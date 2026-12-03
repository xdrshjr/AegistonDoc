// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react"
import remarkGfm from "remark-gfm"
import { afterEach, expect, it, vi } from "vitest"
import { RichMessage } from "../src/components/rich-message"
import { highlightCode } from "../src/components/syntax-highlighter"

vi.mock("remark-gfm", async (importOriginal) => {
  const { default: plugin } = await importOriginal<typeof import("remark-gfm")>()
  return { default: vi.fn(plugin) }
})

vi.mock("../src/components/syntax-highlighter", () => ({
  highlightCode: vi.fn(async () => '<pre class="shiki"><code>highlighted</code></pre>'),
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

it("renders GFM in a narrow message column", () => {
  render(
    <RichMessage
      text={[
        "## Result",
        "**Important**",
        "1. Ordered item",
        "",
        "- Bullet item",
        "- [x] Task",
        "",
        "| Name | Value |",
        "| --- | --- |",
        "| Sample | 42 |",
        "",
        "See [example](https://example.com).",
      ].join("\n")}
    />,
  )

  expect(screen.getByRole("heading", { level: 2, name: "Result" })).toBeTruthy()
  expect(screen.getByText("Important").tagName).toBe("STRONG")
  expect(screen.getByText("Ordered item").closest("ol")).toBeTruthy()
  expect(screen.getByText("Bullet item").closest("ul")).toBeTruthy()
  const task = screen.getByRole<HTMLInputElement>("checkbox")
  expect(task.checked).toBe(true)
  expect(task.disabled).toBe(true)
  expect(screen.getByRole("table").parentElement?.classList.contains("overflow-x-auto")).toBe(true)
  expect(screen.getByRole("cell", { name: "42" })).toBeTruthy()
  const link = screen.getByRole("link", { name: "example" })
  expect(link.getAttribute("target")).toBe("_blank")
  expect(link.getAttribute("rel")).toBe("noopener noreferrer")
})

it("keeps display math with blank lines together and renders inline math", () => {
  const text = "Inline $x^2$.\n$$\na+b\n\n+c\n$$\n\nA separate paragraph."
  const { container } = render(<RichMessage text={text} streaming />)

  expect(container.querySelectorAll(".katex")).toHaveLength(2)
  const display = container.querySelectorAll(".katex-display")
  expect(display).toHaveLength(1)
  expect(display[0].querySelector("annotation")?.textContent).toContain("a+b\n\n+c")
  expect(container.querySelector("p .katex")).toBeTruthy()
  expect(screen.getByText("A separate paragraph.").tagName).toBe("P")
})

it("keeps inline code inline and highlights a streaming fence only after it closes", async () => {
  vi.useFakeTimers()
  const text = "Use `sum`.\n\n```js\nconst n = 1\n\n**literal"
  const { container, rerender } = render(<RichMessage text={text} streaming />)

  expect(screen.getByText("sum").closest("pre")).toBeNull()
  expect(container.querySelector("pre > code")?.textContent).toBe("const n = 1\n\n**literal")
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150)
    await vi.dynamicImportSettled()
  })
  expect(highlightCode).not.toHaveBeenCalled()

  rerender(<RichMessage text={text + "\n```"} streaming />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100)
    await vi.dynamicImportSettled()
  })
  expect(highlightCode).toHaveBeenCalledExactlyOnceWith("const n = 1\n\n**literal", "js")
  expect(container.querySelector("pre.shiki")).toBeTruthy()
})

it("highlights an unfinished fence when the stream ends", async () => {
  vi.useFakeTimers()
  const text = "~~~js\nx"
  const { rerender } = render(<RichMessage text={text} streaming />)
  rerender(<RichMessage text={text} />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100)
    await vi.dynamicImportSettled()
  })
  expect(highlightCode).toHaveBeenCalledExactlyOnceWith("x", "js")
})

it("highlights a closed fence before an open fence in the same quote", async () => {
  vi.useFakeTimers()
  const text = "> ~~~js\n> first()\n> ~~~\n>\n> ~~~~js\n> second()\n> ~~~\n>"
  const { container } = render(<RichMessage text={text} streaming />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150)
    await vi.dynamicImportSettled()
  })

  expect(highlightCode).toHaveBeenCalledExactlyOnceWith("first()", "js")
  expect(container.querySelector("pre:not(.shiki) > code")?.textContent).toBe("second()\n~~~")
})

it("smooths incomplete formatting, links and display math at the streaming tail", () => {
  const { container, rerender } = render(<RichMessage text="**正在输出" streaming />)
  expect(screen.getByText("正在输出").tagName).toBe("STRONG")
  expect(container.textContent).toBe("正在输出")

  rerender(<RichMessage text="Use `sum" streaming />)
  expect(screen.getByText("sum").tagName).toBe("CODE")

  rerender(<RichMessage text="[Read this](https://example" streaming />)
  expect(screen.getByText("Read this")).toBeTruthy()
  expect(screen.queryByRole("link")).toBeNull()

  rerender(<RichMessage text={"$$\nx^2\n\n+y"} streaming />)
  expect(container.querySelector(".katex-display annotation")?.textContent).toContain("x^2\n\n+y")
})

it("retains stable DOM nodes and parses only the newly appended block", () => {
  const prefix = "# Stable heading\n\nA stable paragraph."
  const { rerender } = render(<RichMessage text={prefix} streaming />)
  const heading = screen.getByRole("heading", { name: "Stable heading" })
  const paragraph = screen.getByText("A stable paragraph.")
  vi.mocked(remarkGfm).mockClear()

  rerender(<RichMessage text={prefix + "\n\n**New paragraph"} streaming />)

  expect(screen.getByRole("heading", { name: "Stable heading" })).toBe(heading)
  expect(screen.getByText("A stable paragraph.")).toBe(paragraph)
  expect(screen.getByText("New paragraph").tagName).toBe("STRONG")
  expect(remarkGfm).toHaveBeenCalledTimes(1)
})

it("resolves reference links as their definitions arrive and after the stream ends", () => {
  const prefix = "[Read more][source]\n$$x^2$$"
  const { container, rerender } = render(<RichMessage text={prefix} streaming />)
  expect(screen.queryByRole("link")).toBeNull()
  const text = prefix + '\n\n[source]: https://example.com "Source"'
  rerender(<RichMessage text={text} streaming />)
  expect(screen.getByRole("link", { name: "Read more" }).getAttribute("href")).toBe(
    "https://example.com",
  )
  expect(container.querySelector(".katex-display")).toBeTruthy()

  rerender(<RichMessage text={text} />)
  expect(screen.getByRole("link", { name: "Read more" }).getAttribute("title")).toBe("Source")
})

it("escapes raw HTML and filters unsafe URLs", () => {
  const { container } = render(
    <RichMessage
      text={[
        "<script>window.alert('xss')</script>",
        "",
        "<img src=x onerror=alert(1)>",
        "",
        "[Unsafe](javascript:alert%281%29)",
      ].join("\n")}
    />,
  )
  expect(container.querySelector("script, img, [onerror]")).toBeNull()
  expect(screen.getByText("Unsafe").closest("a")?.getAttribute("href")).toBe("")
})
