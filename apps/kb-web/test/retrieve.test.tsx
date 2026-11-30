// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react"
import { expect, it } from "vitest"
import type {
  CitationItem,
  ConflictComparison,
  QaResponse,
  RetrieveResponse,
  RetrievedChunk,
  VerifyClaimsResponse,
} from "@workspace/api-client/kb"
import { zQaRequest, zRetrieveRequest, zVerifyClaimsRequest } from "@workspace/api-client/kb/zod"
import { click, fill, tab } from "../../../packages/ui/test/workbench-harness"
import { mountKb } from "./phase4-harness"

const docA = "01000000-0000-4000-8000-000000000001"
const docB = "02000000-0000-4000-8000-000000000002"
const tripleA = "03000000-0000-4000-8000-000000000003"
const tripleB = "04000000-0000-4000-8000-000000000004"
const subject = "接收机 + DSP"
const citation: CitationItem = {
  index: 1,
  chunk_id: "signal-formula",
  document_id: docA,
  document_title: "信号分析实验",
  section_path: "信噪比计算",
  page_no: 3,
  bbox: [25, 90, 490, 140],
  quote: "试验测得信噪比为 18.5 dB。",
  latex_content: "10 \\log_{10}{P_s \\over P_n}",
}
const conflict: ConflictComparison = {
  metric_key: "receiver.snr",
  subject_name: subject,
  object_name: "信噪比",
  predicate: "ACHIEVES",
  severity: "high",
  summary: "两份研究给出了不同的信噪比",
  side_a: {
    triple_id: tripleA,
    document_id: docA,
    document_title: citation.document_title,
    chunk_id: citation.chunk_id,
    page_no: citation.page_no,
    bbox: citation.bbox,
    condition: "25 °C",
    value: "18.5",
    unit: "dB",
  },
  side_b: {
    triple_id: tripleB,
    document_id: docB,
    document_title: "接收机复现实验",
    chunk_id: "comparison",
    page_no: 7,
    bbox: [200, 800, 900, 940],
    condition: "25 °C",
    value: "21",
    unit: "dB",
  },
}
const chunk: RetrievedChunk = {
  chunk_id: citation.chunk_id,
  document_id: docA,
  document_title: citation.document_title,
  doc_type: "paper",
  venue: "ICASSP",
  published_year: 2025,
  doi: null,
  chunk_index: 0,
  content_type: "formula",
  section_path: citation.section_path,
  content: citation.quote,
  latex_content: citation.latex_content ?? null,
  figure_oss_key: null,
  page_no: citation.page_no,
  bbox: citation.bbox,
  channels: ["keyword", "vector", "graph"],
  scores: { keyword: 0.5, vector: 0.25, graph: 0.77, rrf: 0.04, rerank: 0.9 },
}
const retrieved: RetrieveResponse = {
  query: "接收机的 SNR？",
  normalized_query: "接收机 信噪比",
  matched_terms: ["信噪比"],
  latency_ms: 38,
  reranked: true,
  items: [chunk],
  conflicts: [conflict],
  channel_latencies_ms: { keyword: 4, vector: 8, graph: 12 },
  channel_status: { keyword: "ok", vector: "ok", graph: "ok" },
  graph_nodes: [{ id: "receiver", name: subject, label: "Device" }],
  graph_edges: [],
}
const download = "/api/v1/storage/test-signed.pdf?exp=9999999999&sig=test"

function documentFixture(path: string) {
  if (path === "/api/v1/kb/documents/" + docA)
    return { file_name: "receiver.pdf", mime_type: "application/pdf" }
  if (path === "/api/v1/kb/documents/" + docA + "/download-url") return { url: download }
}

it("submits hybrid retrieval controls and shows scored chunks, conflict sources, graph links and lazy PDF provenance", async () => {
  const { requests } = mountKb("/retrieve", "kb_viewer", ({ url }) =>
    url.pathname === "/api/v1/kb/retrieve" ? retrieved : documentFixture(url.pathname),
  )
  await screen.findByLabelText("检索问题")
  fill("检索问题", " 接收机的 SNR？ ")
  fill("Top K", "10")
  fill("图谱最大跳数", "3")
  click("Apache AGE")
  click("pgvector")
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "PGroonga" }).disabled).toBe(true)
  click("pgvector")
  fireEvent.click(screen.getByRole("switch", { name: "仅已审核" }))
  fireEvent.click(screen.getByRole("checkbox", { name: "paper" }))
  fireEvent.click(screen.getByRole("checkbox", { name: "formula" }))
  click("开始检索")

  await screen.findByText("38 ms")
  const request = requests.find(({ url }) => url.pathname === "/api/v1/kb/retrieve")
  expect(request?.method).toBe("post")
  expect(zRetrieveRequest.parse(request?.body)).toEqual({
    query: "接收机的 SNR？",
    channels: ["keyword", "vector"],
    top_k: 10,
    max_hops: 3,
    use_rerank: true,
    approved_only: true,
    doc_types: ["paper"],
    content_types: ["formula"],
  })
  for (const text of ["4 ms", "8 ms", "12 ms", "已精排", "规范化查询 · 接收机 信噪比", "信噪比"]) {
    expect(screen.getByText(text)).toBeTruthy()
  }
  const comparison = within(screen.getByRole("region", { name: "指标冲突对比" }))
  expect(comparison.getByText(conflict.summary)).toBeTruthy()
  for (const [label, side] of [
    ["A", conflict.side_a],
    ["B", conflict.side_b],
  ] as const) {
    const source = within(comparison.getByRole("heading", { name: "来源 " + label }).parentElement!)
    expect(source.getByText(side.document_title)).toBeTruthy()
    expect(source.getByText(side.value + " " + side.unit)).toBeTruthy()
    expect(source.getByRole("link", { name: "查看三元组" }).getAttribute("href")).toBe(
      "/graph?triple=" + side.triple_id + "&entity=" + encodeURIComponent(subject),
    )
    expect(source.getByRole("link", { name: "原文审核" }).getAttribute("href")).toBe(
      "/review?document=" + side.document_id,
    )
  }
  expect(screen.getByRole("link", { name: subject }).getAttribute("href")).toBe(
    "/graph?entity=" + encodeURIComponent(subject),
  )
  const chunks = screen.getByRole("region", { name: "召回切片列表" })
  for (const score of ["0.5000", "0.2500", "0.7700", "0.0400", "0.9000"]) {
    expect(within(chunks).getByText(score).classList.contains("tabular-nums")).toBe(true)
  }
  expect(chunks.querySelector(".katex")).toBeTruthy()
  expect(requests.some(({ url }) => url.pathname.includes("/documents/"))).toBe(false)
  click("预览页码定位")
  expect((await screen.findByRole("link", { name: "打开原文" })).getAttribute("href")).toBe(
    download,
  )
})

it("posts grounded QA and focuses the cited page and BBox when a citation is selected", async () => {
  const answer = "采用带限滤波可以改善接收机的信噪比。[1]"
  const response: QaResponse = {
    query: "如何改善信噪比？",
    answer: answer + "\n\n$$x^2+y^2$$",
    citations: [citation],
    latency_ms: 88,
    synthesized_by: "llm",
    retrieved: [chunk],
    conflicts: [conflict],
  }
  const { requests } = mountKb("/retrieve", "kb_editor", ({ url }) =>
    url.pathname === "/api/v1/kb/qa" ? response : documentFixture(url.pathname),
  )
  await screen.findByRole("tab", { name: "溯源问答 (RAG QA)" })
  tab("溯源问答 (RAG QA)")
  fill("问答问题", response.query)
  click("生成答案")
  await screen.findByText(answer)
  const request = requests.find(({ url }) => url.pathname === "/api/v1/kb/qa")
  expect(request?.method).toBe("post")
  expect(zQaRequest.parse(request?.body)).toMatchObject({
    query: response.query,
    top_k: 8,
    max_hops: 2,
    use_rerank: true,
    approved_only: false,
    include_conflicts: true,
  })
  expect(screen.getByRole("region", { name: "溯源回答" }).querySelector(".katex")).toBeTruthy()
  const citations = within(screen.getByRole("region", { name: "引用溯源列表" }))
  expect(citations.getByText(citation.quote)).toBeTruthy()
  const citeButton = citations.getByText(citation.document_title).closest("button")!
  citeButton.focus()
  fireEvent.click(citeButton)
  const preview = await screen.findByRole("complementary", { name: "检索证据预览" })
  expect(document.activeElement).toBe(preview)
  const highlight = within(preview).getByRole("img", { name: "p.3 · [25, 90, 490, 140]" })
  expect(highlight.getAttribute("data-bbox-highlight")).toBe("true")
  expect(
    (await within(preview).findByRole("link", { name: "打开原文" })).getAttribute("href"),
  ).toBe(download)
  expect(
    requests
      .filter(({ url }) => url.pathname.includes("/documents/"))
      .map(({ url }) => url.pathname)
      .sort(),
  ).toEqual(["/api/v1/kb/documents/" + docA, "/api/v1/kb/documents/" + docA + "/download-url"])
  fireEvent.keyDown(window, { key: "Escape" })
  expect(screen.queryByRole("complementary", { name: "检索证据预览" })).toBeNull()
  expect(document.activeElement).toBe(citeButton)
})

it("posts multiple academic claims and displays verdicts, explanations and evidence", async () => {
  const texts = ["信噪比达 18.5 dB", "信噪比仅有 5 dB", "信噪比在研究间一致"]
  const reasons = ["原文直接支持此数值", "原文报告了更高的值", "各研究测量结果不同"]
  const response: VerifyClaimsResponse = {
    latency_ms: 123,
    results: (["supported", "contradicted", "conflicting_sources"] as const).map(
      (verdict, index) => ({
        claim_id: "c" + (index + 1),
        text: texts[index],
        confidence: 0.92,
        verdict,
        explanation: reasons[index],
        supporting_citations: index !== 1 ? [citation] : [],
        contradicting_citations: index === 1 ? [citation] : [],
        conflicts: index === 2 ? [conflict] : [],
      }),
    ),
  }
  const { requests } = mountKb("/retrieve", "kb_viewer", ({ url }) =>
    url.pathname.endsWith("/verify-claims") ? response : undefined,
  )
  await screen.findByRole("tab", { name: "学术断言核验" })
  tab("学术断言核验")
  fill("断言文本 c1", texts[0])
  fill("主体", subject)
  fill("断言数值", "18.5")
  fill("单位", "dB")
  click("添加断言")
  click("添加断言")
  fill("断言文本 c2", texts[1])
  fill("断言文本 c3", texts[2])
  click("添加断言")
  click("移除断言 c4")
  fill("Top K", "15")
  fireEvent.click(screen.getByRole("switch", { name: "仅已审核" }))
  click("核验断言")
  await screen.findByText("123 ms")
  const request = requests.find(({ url }) => url.pathname === "/api/v1/kb/verify-claims")
  expect(request?.method).toBe("post")
  expect(zVerifyClaimsRequest.parse(request?.body)).toEqual({
    top_k: 15,
    approved_only: true,
    claims: [
      {
        claim_id: "c1",
        text: texts[0],
        subject_name: subject,
        claimed_value: "18.5",
        claimed_unit: "dB",
      },
      { claim_id: "c2", text: texts[1] },
      { claim_id: "c3", text: texts[2] },
    ],
  })
  for (const verdict of response.results) {
    const result = within(screen.getByRole("region", { name: "核验结果 " + verdict.claim_id }))
    expect(result.getByText(verdict.verdict)).toBeTruthy()
    expect(result.getByText(verdict.explanation)).toBeTruthy()
    expect(result.getByText("92.0%")).toBeTruthy()
  }
  expect(screen.getByRole("region", { name: "指标冲突对比" })).toBeTruthy()
})
