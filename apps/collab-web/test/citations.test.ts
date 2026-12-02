import { expect, it, vi } from "vitest"
import {
  citationFromFields,
  citationFromItem,
  formatCitations,
  parseBibTeX,
} from "../src/lib/citations"

const article = {
  type: "article-journal" as const,
  title: "Signal Processing",
  authors: "Smith, Alice",
  venue: "Example Journal",
  year: "2024",
  volume: "2",
  issue: "3",
  pages: "11-15",
}

it("renders GB/T 7714-2015 journal, book and proceedings references with sequential numbers", () => {
  const results = formatCitations(
    [
      citationFromFields(
        { ...article, title: "毫米波测量", authors: "张三；李四", venue: "电子学报" },
        "zh",
      ),
      citationFromFields(article, "en"),
      citationFromFields(
        {
          type: "book",
          title: "测量手册",
          authors: "王五",
          year: "2020",
          publisher: "科学出版社",
          place: "北京",
        },
        "book",
      ),
      citationFromFields(
        {
          type: "paper-conference",
          title: "Beam Tests",
          authors: "Liu, Ming",
          venue: "Proceedings of Measurement",
          year: "2025",
        },
        "conference",
      ),
    ],
    "gb-t-7714-2015",
  )
  expect(results.map(({ inline }) => inline)).toEqual(["[1]", "[2]", "[3]", "[4]"])
  expect(results[0].reference).toMatch(
    /^\[1\]\s*张三[，,]\s*李四.*毫米波测量\[J\].*电子学报,\s*2024,\s*2\(3\):\s*11[-–]15/,
  )
  expect(results[1].reference).toMatch(/^\[2\]\s*SMITH A.*Signal Processing\[J\].*Example Journal/)
  expect(results[2].reference).toMatch(/测量手册\[M\].*北京:\s*科学出版社,\s*2020/)
  expect(results[3].reference).toMatch(/Beam Tests\[C\].*Proceedings of Measurement/)
  const online = citationFromFields(
    { ...article, doi: "https://doi.org/10.1000/example" },
    "online",
  )
  expect(formatCitations([online], "gb-t-7714-2015")[0].reference).toMatch(
    /\[J\/OL\].*10\.1000\/example/,
  )
})

it("renders IEEE citations offline and parses BibTeX", () => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"))
  try {
    const [entry] = parseBibTeX(
      "@article{smith, author={Alice Smith}, title={Signal Processing}, journal={Example Journal}, year={2024}, volume={2}, number={3}, pages={11--15}, doi={10.1000/example}}",
    )
    expect(entry["container-title"]).toBe(article.venue)
    const [result] = formatCitations([entry], "ieee")
    expect(result.inline).toBe("[1]")
    expect(result.reference).toMatch(
      /^\[1\]\s*A\. Smith, [“"]Signal [Pp]rocessing,[”"] Example Journal, vol\. 2, no\. 3, pp\. 11[-–]15, 2024/,
    )
    expect(result.reference).toContain("10.1000/example")
    expect(network).not.toHaveBeenCalled()
    expect(() => parseBibTeX("https://example.com/article")).toThrow()
  } finally {
    network.mockRestore()
  }
})

it("converts research evidence to one reference per source document", () => {
  const item = {
    document_id: "paper",
    chunk_id: "page-21",
    document_title: "电磁测量综述",
    index: 8,
    page_no: 21,
    quote: "原始证据",
  }
  const entry = citationFromItem(item)
  expect(entry).toMatchObject({
    id: "research:paper",
    title: item.document_title,
    type: "document",
    language: "zh-CN",
  })
  expect(entry).not.toHaveProperty("author")
  expect(citationFromItem({ ...item, chunk_id: "page-22" }).id).toBe(entry.id)
  const [result] = formatCitations([entry], "gb-t-7714-2015")
  expect(result.inline).toBe("[1]")
  expect(result.reference).not.toContain(item.quote)
})
