// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, describe, expect, it } from "vitest"
import { createAuthStore, setupApiClient } from "@workspace/api-client/auth"
import type {
  ConflictComparison,
  GraphProvenanceResponse,
  GraphSubgraphResponse,
  KbTripleInfo,
  ProvenanceChunkItem,
} from "@workspace/api-client/kb"
import { AuthProvider } from "@workspace/ui/auth"
import { ThemeProvider } from "@workspace/ui/components/theme-provider"
import { createClient } from "../../../packages/api-client/src/kb/client"
import { click, empty, fill, session, tab } from "../../../packages/ui/test/workbench-harness"
import { App } from "../src/App"
import { normalizeBboxRect } from "../src/lib/bbox"
import { buildG6GraphData } from "../src/lib/graph-model"

const tripleA = "00000000-0000-4000-8000-000000000101"
const tripleB = "00000000-0000-4000-8000-000000000102"
const documentA = "00000000-0000-4000-8000-000000000201"
const documentB = "00000000-0000-4000-8000-000000000202"
const subject = "接收机 + DSP"
const object = "信噪比"
const downloadUrl = "/api/v1/storage/signed/kb%2Freceiver.pdf?exp=9999999999&sig=test"
const figureUrl = "/api/v1/storage/signed/kb%2Ffigure.png?exp=9999999999&sig=test"
const triple: KbTripleInfo = {
  id: tripleA,
  subject_name: subject,
  subject_type: "Device",
  predicate: "ACHIEVES",
  object_name: object,
  object_type: "Metric",
  metric_value: "18.5",
  metric_unit: "dB",
  condition: "25 °C",
  document_id: documentA,
  chunk_id: "formula",
  page_no: 3,
  bbox: [25, 90, 490, 140],
  age_edge_id: null,
  review_status: "approved",
  reviewed_by_id: null,
  version: 1,
}
const comparison: KbTripleInfo = {
  ...triple,
  id: tripleB,
  document_id: documentB,
  chunk_id: "comparison",
  page_no: 7,
  bbox: [200, 800, 900, 940],
  metric_value: "21",
}
const formula: ProvenanceChunkItem = {
  chunk_id: "formula",
  document_id: documentA,
  document_title: "接收机信噪比研究",
  file_name: "receiver.pdf",
  mime_type: "application/pdf",
  page_no: 3,
  bbox: [25, 90, 490, 140],
  content_type: "formula",
  section_path: "噪声模型",
  content: "信噪比公式",
  latex_content: "x^2 + y^2",
  figure_oss_key: null,
  figure_url: null,
  download_url: downloadUrl,
}
const figure: ProvenanceChunkItem = {
  ...formula,
  chunk_id: "figure",
  bbox: [25, 150, 490, 275],
  content_type: "figure",
  content: "接收链路图",
  latex_content: null,
  figure_oss_key: "kb/figure.png",
  figure_url: figureUrl,
}
const comparisonChunk: ProvenanceChunkItem = {
  ...formula,
  chunk_id: "comparison",
  document_id: documentB,
  document_title: "接收机对照研究",
  file_name: "comparison.md",
  mime_type: "text/markdown",
  page_no: 7,
  bbox: [200, 800, 900, 940],
  content_type: "text",
  content: "对照实验结果",
  latex_content: null,
  download_url: "https://oss.example.test/comparison.md?sig=test",
}
const conflict: ConflictComparison = {
  conflict_id: "conflict-1",
  metric_key: "receiver.snr",
  subject_name: subject,
  object_name: object,
  predicate: "ACHIEVES",
  severity: "high",
  summary: "两份来源报告的信噪比不同",
  resolution_status: "open",
  side_a: {
    triple_id: tripleA,
    document_id: documentA,
    document_title: formula.document_title,
    chunk_id: formula.chunk_id,
    page_no: 3,
    bbox: formula.bbox,
    condition: "25 °C",
    value: "18.5",
    unit: "dB",
  },
  side_b: {
    triple_id: tripleB,
    document_id: documentB,
    document_title: comparisonChunk.document_title,
    chunk_id: comparisonChunk.chunk_id,
    page_no: 7,
    bbox: comparisonChunk.bbox,
    condition: "25 °C",
    value: "21",
    unit: "dB",
  },
}
const graph: GraphSubgraphResponse = {
  nodes: [
    { id: "device", name: subject, label: "Device", degree: 2, open_conflict_count: 1 },
    { id: "metric", name: object, label: "Metric", degree: 451, open_conflict_count: 1 },
    { id: "algorithm", name: "滤波算法", label: "Algorithm", degree: 1 },
    { id: "literature", name: "接收机论文", label: "Literature" },
  ],
  edges: [
    {
      id: "e1",
      source: "device",
      target: "metric",
      predicate: "ACHIEVES",
      triple_id: tripleA,
      document_id: documentA,
      chunk_id: "formula",
      page_no: 3,
      bbox: triple.bbox,
      metric_value: "18.5",
      metric_unit: "dB",
      condition: "25 °C",
      review_status: "approved",
    },
    {
      id: "e2",
      source: "literature",
      target: "algorithm",
      predicate: "CITES",
      metric_value: "too long to put in the edge label",
    },
  ],
  total_triples: 18,
}

type Request = { method: string; url: URL }
const disposers: Array<() => void> = []
afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0)) dispose()
})

function mountGraph(path = "/graph", role: "kb_admin" | "kb_editor" | "kb_viewer" = "kb_viewer") {
  // Capture the serialized SDK URL so repeated FastAPI query parameters are tested.
  const client = createClient()
  const store = createAuthStore()
  const auth = setupApiClient(client, store)
  const initial = session(role)
  const requests: Request[] = []
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  store.getState().setSession(initial)
  client.setConfig({
    adapter: async (config) => {
      const url = new URL(config.url!, "http://test")
      requests.push({ url, method: config.method! })
      let data: unknown = empty
      switch (url.pathname) {
        case "/api/v1/auth/me":
          data = initial.user
          break
        case "/api/v1/kb/graph/subgraph":
          data = graph
          break
        case "/api/v1/kb/graph/provenance":
          data = {
            entity_name: url.searchParams.get("entity_name"),
            triples: url.searchParams.has("triple_id") ? [triple] : [triple, comparison],
            chunks: [formula, figure, comparisonChunk],
            conflicts: [conflict],
          } satisfies GraphProvenanceResponse
          break
        case "/api/v1/kb/triples":
          data = { items: [triple], total: 1 }
      }
      return { data, status: 200, statusText: "OK", headers: {}, config }
    },
  })
  disposers.push(() => {
    auth.dispose()
    cache.clear()
  })
  render(
    <ThemeProvider app="kb">
      <QueryClientProvider client={cache}>
        <AuthProvider client={auth}>
          <MemoryRouter initialEntries={[path]}>
            <App />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>,
  )
  return requests
}

function graphRequests(requests: Request[], endpoint: "subgraph" | "provenance") {
  return requests
    .filter(
      ({ method, url }) => method === "get" && url.pathname === "/api/v1/kb/graph/" + endpoint,
    )
    .map(({ url }) => url.searchParams)
}

function inspector() {
  return within(screen.getByRole("complementary", { name: "图谱溯源检查器" }))
}

describe("BBox normalization", () => {
  it("converts PDF points and swaps reversed coordinates", () => {
    const expected = { left: 0.25, top: 0.25, width: 0.5, height: 0.5 }
    expect(normalizeBboxRect([153, 198, 459, 594], 612, 792)).toEqual(expected)
    expect(normalizeBboxRect([459, 594, 153, 198], 612, 792)).toEqual(expected)
  })

  it("converts MinerU grid values and accepts normalized ratios", () => {
    expect(normalizeBboxRect([200, 800, 900, 940], 612, 792)).toEqual({
      left: 0.2,
      top: 0.8,
      width: 0.7,
      height: 0.1399999999999999,
    })
    expect(normalizeBboxRect([0, 0.25, 0.25, 0.75], 612, 792)).toEqual({
      left: 0,
      top: 0.25,
      width: 0.25,
      height: 0.5,
    })
  })

  it("clamps fallbacks and rejects malformed, non-finite, or zero-area boxes", () => {
    expect(normalizeBboxRect([-10, 0, 1500, 2000], 612, 792)).toEqual({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
    })
    for (const bbox of [
      null,
      undefined,
      [],
      [0, 0, 1],
      [0, 0, 0, 1],
      [0, 0, 1, NaN],
      [0, 0, Infinity, 1],
    ]) {
      expect(normalizeBboxRect(bbox, 612, 792)).toBeNull()
    }
    expect(normalizeBboxRect([0, 0, 1, 1], 0, 792)).toBeNull()
  })
})

it("maps both themes, conflict rings, directional edge labels and selection states to G6", () => {
  const dark = buildG6GraphData(graph, true, { nodeId: "metric", edgeId: "e1" }, new Set([tripleA]))
  const light = buildG6GraphData(graph, false)
  expect(dark.nodes.map(({ style }) => style.fill)).toEqual([
    "#f59e0b",
    "#27b4ad",
    "#6875e8",
    "#27a644",
  ])
  expect(light.nodes.map(({ style }) => style.fill)).toEqual([
    "#d97706",
    "#149690",
    "#5e6ad2",
    "#1f8a39",
  ])
  expect(dark.nodes[1]).toMatchObject({
    states: ["selected"],
    style: { size: 38, stroke: "#e5484d", badges: [{ text: "1" }] },
  })
  expect(dark.nodes[2]).toMatchObject({ states: [], style: { stroke: "#6875e8", badges: [] } })
  expect(dark.edges[0]).toMatchObject({
    states: ["conflict", "selected"],
    style: { labelText: "ACHIEVES · 18.5 dB", endArrow: true },
  })
  expect(dark.edges[1]).toMatchObject({ states: [], style: { labelText: "CITES", endArrow: true } })
})

it.each(["kb_viewer", "kb_editor", "kb_admin"] as const)(
  "gives %s read access through the overview shortcut",
  async (role) => {
    const requests = mountGraph("/", role)
    const shortcuts = await screen.findByRole("region", { name: "快捷入口" })
    const entry = within(shortcuts).getByRole("link", { name: "知识图谱" })
    expect(entry.getAttribute("href")).toBe("/graph")
    fireEvent.click(entry)
    await screen.findByText("节点与关系索引")
    expect(graphRequests(requests, "subgraph")).toHaveLength(1)
    expect(requests.every(({ method }) => method === "get")).toBe(true)
  },
)

it("serializes multi-filters, keywords, depth, edge limit and entry and exit from focused expansion", async () => {
  const requests = mountGraph()
  await screen.findByText("节点与关系索引")
  const latest = () => graphRequests(requests, "subgraph").at(-1)!
  expect(Object.fromEntries(latest())).toEqual({ max_hops: "2", limit: "50" })
  const entities = within(screen.getByRole("group", { name: "实体类型" }))
  for (const name of ["Metric", "Device"]) {
    const button = entities.getByRole("button", { name })
    fireEvent.click(button)
    expect(button.getAttribute("aria-pressed")).toBe("true")
  }
  const predicates = within(screen.getByRole("group", { name: "谓词" }))
  for (const name of ["CITES", "ACHIEVES"])
    fireEvent.click(predicates.getByRole("button", { name }))
  expect(screen.getByPlaceholderText("搜索实体…")).toBe(screen.getByLabelText("搜索图谱实体"))
  fill("搜索图谱实体", "  接收机  ")
  click("搜索")
  fill("跳数", "3")
  fill("边上限", "200")
  await waitFor(() => {
    expect(latest().getAll("entity_types")).toEqual(["Metric", "Device"])
    expect(latest().getAll("predicates")).toEqual(["CITES", "ACHIEVES"])
    expect(latest().get("q")).toBe("接收机")
    expect(latest().get("max_hops")).toBe("3")
    expect(latest().get("limit")).toBe("200")
  })

  fireEvent.click(await screen.findByRole("button", { name: /接收机 \+ DSP · Device/ }))
  click("以该实体为中心展开")
  await waitFor(() => expect(latest().get("entity_name")).toBe(subject))
  expect(latest().get("max_hops")).toBe("3")
  expect(latest().has("q")).toBe(false)
  click("返回全局子图")
  await waitFor(() => expect(latest().has("entity_name")).toBe(false))

  fireEvent.click(await screen.findByRole("button", { name: `展开 ${subject}` }))
  await screen.findByText(`中心实体 · ${subject}`)
  expect(screen.getByLabelText<HTMLSelectElement>("跳数").value).toBe("3")
})

it("opens node provenance, displays KaTeX and local storage links, and jumps to related sources", async () => {
  const requests = mountGraph()
  fireEvent.click(await screen.findByRole("button", { name: /接收机 \+ DSP · Device/ }))
  const panel = inspector()
  const first = await panel.findByRole("img", { name: "p.3 · [25, 90, 490, 140]" })
  expect(graphRequests(requests, "provenance").map((params) => Object.fromEntries(params))).toEqual(
    [{ entity_name: subject }],
  )
  expect(first.getAttribute("data-bbox-highlight")).toBe("true")
  expect(first.parentElement?.querySelectorAll(":scope > div")).toHaveLength(2)
  expect(panel.getByRole("group", { name: "原文页坐标示意画布" })).toBeTruthy()
  expect(
    panel
      .getByRole("region", { name: "PDF 原文页码与 Bounding Box 高亮溯源" })
      .querySelector(".katex"),
  ).toBeTruthy()
  expect(panel.getByRole("link", { name: "打开原文" }).getAttribute("href")).toBe(downloadUrl)
  expect(panel.getByRole("link", { name: "查看文献审核" }).getAttribute("href")).toBe(
    "/review?document=" + documentA,
  )

  fill("来源切片", "figure")
  const preview = panel.getByRole("img", { name: "接收链路图" })
  expect(preview.getAttribute("src")).toBe(figureUrl)
  expect(preview.getAttribute("referrerpolicy")).toBe("no-referrer")
  expect(
    panel
      .getByRole("img", { name: "p.3 · [25, 150, 490, 275]" })
      .getAttribute("data-bbox-highlight"),
  ).toBe("true")
  const related = within(panel.getByRole("region", { name: "关联三元组" }))
  fireEvent.click(related.getByRole("button", { name: /p\.7/ }))
  expect(panel.getByRole("img", { name: "p.7 · [200, 800, 900, 940]" })).toBeTruthy()
  expect(panel.getByText("对照实验结果")).toBeTruthy()
})

it("opens edge provenance and jumps directly to each conflict side", async () => {
  const requests = mountGraph()
  fireEvent.click(await screen.findByRole("button", { name: /ACHIEVES · 18.5 dB → 信噪比/ }))
  const panel = inspector()
  await panel.findByRole("img", { name: "p.3 · [25, 90, 490, 140]" })
  expect(graphRequests(requests, "provenance").map((params) => Object.fromEntries(params))).toEqual(
    [{ triple_id: tripleA }],
  )
  expect(panel.getByRole("heading", { name: `${subject} → ACHIEVES → ${object}` })).toBeTruthy()
  expect(panel.getByText(conflict.summary)).toBeTruthy()
  click("定位 B 原文")
  const box = panel.getByRole("img", { name: "p.7 · [200, 800, 900, 940]" })
  expect(box.getAttribute("data-bbox-highlight")).toBe("true")
  expect(Number.parseFloat(box.style.left)).toBeCloseTo(20)
  expect(Number.parseFloat(box.style.top)).toBeCloseTo(80)
  expect(panel.getByRole("link", { name: "打开原文" }).getAttribute("href")).toBe(
    comparisonChunk.download_url,
  )
  click("定位 A 原文")
  expect(panel.getByRole("img", { name: "p.3 · [25, 90, 490, 140]" })).toBeTruthy()
})

it("prioritizes a deep-linked triple and initializes the entity and hop depth", async () => {
  const requests = mountGraph(
    `/graph?triple=${tripleA}&entity=${encodeURIComponent(subject)}&hops=3`,
  )
  await inspector().findByRole("img", { name: "p.3 · [25, 90, 490, 140]" })
  expect(Object.fromEntries(graphRequests(requests, "provenance")[0])).toEqual({
    triple_id: tripleA,
  })
  expect(Object.fromEntries(graphRequests(requests, "subgraph")[0])).toEqual({
    entity_name: subject,
    max_hops: "3",
    limit: "50",
  })
  expect(
    (await screen.findByRole("button", { name: /ACHIEVES · 18.5 dB → 信噪比/ })).getAttribute(
      "aria-pressed",
    ),
  ).toBe("true")
})

it("opens an entity-only deep link and ignores out-of-range hop depths", async () => {
  const requests = mountGraph(`/graph?entity=${encodeURIComponent(subject)}&hops=10`)
  await inspector().findByRole("heading", { name: subject })
  await waitFor(() => expect(graphRequests(requests, "subgraph")[0]?.get("max_hops")).toBe("2"))
  expect(Object.fromEntries(graphRequests(requests, "provenance")[0])).toEqual({
    entity_name: subject,
  })
})

it("lets a viewer follow the encoded graph link from a review row", async () => {
  const requests = mountGraph("/review")
  tab("三元组")
  const link = await screen.findByRole("link", { name: "图谱溯源" })
  expect(link.getAttribute("href")).toBe(
    `/graph?triple=${tripleA}&entity=${encodeURIComponent(subject)}`,
  )
  expect(screen.queryByRole("button", { name: "通过" })).toBeNull()
  fireEvent.click(link)
  await inspector().findByRole("group", { name: "原文页坐标示意画布" })
  expect(graphRequests(requests, "provenance")[0].get("triple_id")).toBe(tripleA)
  expect(requests.every(({ method }) => method === "get")).toBe(true)
})
