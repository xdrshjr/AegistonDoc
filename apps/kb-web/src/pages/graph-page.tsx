import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useSearchParams } from "react-router"
import {
  getKbGraphProvenance,
  getKbGraphSubgraph,
  listKbConflicts,
  type Edge,
  type GetKbGraphProvenanceData,
  type GetKbGraphSubgraphData,
  type GraphEdgeItem,
  type Vertex,
} from "@workspace/api-client/kb"
import { zEdge, zVertex } from "@workspace/api-client/kb/zod"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { MetricStrip } from "@workspace/ui/components/table"
import { Action, Chip, QueryStatus, Select } from "@workspace/ui/phase2/common"
import { GraphCanvas } from "../components/graph-canvas"
import { Metric } from "../components/kb-controls"
import type { GraphSelection } from "../lib/graph-model"
import { numeric, useKbOptions } from "../lib/kb-api"
import { GraphProvenance } from "./graph-provenance"

type GraphLink = { entity?: string; triple?: string; hops: number }

function FilterButtons<T extends string>({
  label,
  choices,
  selected,
  change,
}: {
  label: string
  choices: readonly T[]
  selected: T[]
  change: (selected: T[]) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1">
      <span className="mr-1 text-xs text-[var(--fg-secondary)]">{label}</span>
      {choices.map((item) => (
        <Action
          key={item}
          aria-pressed={selected.includes(item)}
          className="aria-pressed:bg-sidebar-accent aria-pressed:text-primary"
          onClick={() =>
            change(
              choices.filter((choice) =>
                choice === item ? !selected.includes(item) : selected.includes(choice),
              ),
            )
          }
        >
          {item}
        </Action>
      ))}
    </div>
  )
}

function edgeTripleId(edge: GraphEdgeItem) {
  return (
    edge.triple_id ??
    (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(edge.id) ? edge.id : undefined)
  )
}

function GraphWorkbench({ entity, triple, hops: initialHops }: GraphLink) {
  const options = useKbOptions()
  const [draft, setDraft] = useState("")
  const [q, setSearch] = useState("")
  const [hops, setHops] = useState(initialHops)
  const [limit, setLimit] = useState(50)
  const [center, setCenter] = useState(entity)
  const [entityTypes, setEntityTypes] = useState<Vertex[]>([])
  const [predicates, setPredicates] = useState<Edge[]>([])
  const [selection, setSelection] = useState<GraphSelection | undefined>(() =>
    triple
      ? { kind: "triple", tripleId: triple }
      : entity
        ? { kind: "entity", name: entity }
        : undefined,
  )

  const graphQuery: GetKbGraphSubgraphData["query"] = {
    entity_name: center,
    q: q || undefined,
    max_hops: hops,
    limit,
    entity_types: entityTypes.length ? entityTypes : undefined,
    predicates: predicates.length ? predicates : undefined,
  }
  const graph = useQuery({
    queryKey: ["kb", "graph", "subgraph", graphQuery],
    queryFn: async ({ signal }) =>
      (await getKbGraphSubgraph({ ...options, signal, query: graphQuery })).data,
  })
  const data = graph.data
  const conflicts = useQuery({
    queryKey: ["kb", "conflicts", "graph-triples"],
    enabled: !!data?.nodes.some((node) => (node.open_conflict_count ?? 0) > 0),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const triples = new Set<string>()
      const pageSize = 200
      let page = 1
      while (true) {
        const { data } = await listKbConflicts({
          ...options,
          signal,
          query: { resolution_status: "open", page, page_size: pageSize },
        })
        for (const conflict of data.items) {
          triples.add(conflict.triple_a_id)
          triples.add(conflict.triple_b_id)
        }
        if (page * pageSize >= data.total || !data.items.length) return triples
        page += 1
      }
    },
  })
  const provenanceQuery: GetKbGraphProvenanceData["query"] =
    selection?.kind === "entity"
      ? { entity_name: selection.name }
      : selection?.tripleId
        ? { triple_id: selection.tripleId }
        : undefined
  const provenance = useQuery({
    queryKey: ["kb", "graph", "provenance", provenanceQuery],
    queryFn: async ({ signal }) =>
      (await getKbGraphProvenance({ ...options, signal, query: provenanceQuery })).data,
    enabled: !!provenanceQuery,
  })
  const conflictTriples = useMemo(
    () =>
      new Set([
        ...(conflicts.data ?? []),
        ...(provenance.data?.conflicts
          .filter((conflict) => (conflict.resolution_status ?? "open") === "open")
          .flatMap(({ side_a, side_b }) => [side_a.triple_id, side_b.triple_id]) ?? []),
      ]),
    [conflicts.data, provenance.data],
  )

  const node =
    selection?.kind === "entity"
      ? (selection.node ?? data?.nodes.find((node) => node.name === selection.name))
      : undefined
  const edge =
    selection?.kind === "triple"
      ? (selection.edge ?? data?.edges.find((edge) => edgeTripleId(edge) === selection.tripleId))
      : undefined
  const inspected =
    selection?.kind === "entity"
      ? { ...selection, node }
      : selection && {
          ...selection,
          edge,
          subject: selection.subject ?? data?.nodes.find((node) => node.id === edge?.source)?.name,
          object: selection.object ?? data?.nodes.find((node) => node.id === edge?.target)?.name,
        }
  const selectionKey =
    selection?.kind === "entity"
      ? `entity:${selection.name}`
      : `triple:${selection?.tripleId ?? selection?.edge?.id ?? ""}`

  function clearSearch() {
    setDraft("")
    setSearch("")
  }

  const hasFilters = Boolean(q || entityTypes.length || predicates.length)
  function clearFilters() {
    clearSearch()
    setEntityTypes([])
    setPredicates([])
  }

  function expand(name: string) {
    clearSearch()
    setCenter(name)
    setSelection({
      kind: "entity",
      name,
      node:
        data?.nodes.find((node) => node.name === name) ?? (node?.name === name ? node : undefined),
    })
  }

  return (
    <section aria-label="知识图谱与溯源" className="bg-[var(--bg-panel)]">
      <TopbarContent
        leading={
          <>
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                setSearch(draft.trim())
              }}
            >
              <Input
                aria-label="搜索图谱实体"
                placeholder="实体名称或关键词"
                className="h-8 w-44 text-[13px] leading-[20px]"
                type="search"
                maxLength={256}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value)
                  if (!event.target.value) setSearch("")
                }}
              />
              <Action size="sm" type="submit" variant="outline" aria-label="搜索">
                <Icons.Search /> 搜索
              </Action>
              <Action
                size="sm"
                type="button"
                aria-label="清除搜索"
                disabled={!draft && !q}
                onClick={clearSearch}
              >
                <Icons.Close /> 清除
              </Action>
            </form>
            <label className="flex items-center gap-1.5 text-[13px] leading-[20px] font-medium text-[var(--fg-secondary)]">
              多跳深度
              <Select
                aria-label="多跳深度"
                className={`h-8 ${numeric}`}
                value={hops}
                onChange={(event) => setHops(Number(event.target.value))}
              >
                {[1, 2, 3].map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </Select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] leading-[20px] font-medium text-[var(--fg-secondary)]">
              最大边数
              <Select
                aria-label="最大边数"
                className={`h-8 ${numeric}`}
                value={limit}
                onChange={(event) => setLimit(Number(event.target.value))}
              >
                {[50, 100, 200].map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </Select>
            </label>
            {hasFilters && (
              <Action size="sm" variant="outline" onClick={clearFilters}>
                清除筛选
              </Action>
            )}
          </>
        }
      />
      <div className="space-y-1 border-b border-[var(--line-subtle)] px-4 py-2">
        <FilterButtons
          label="实体类型"
          choices={zVertex.options}
          selected={entityTypes}
          change={setEntityTypes}
        />
        <FilterButtons
          label="谓词"
          choices={zEdge.options}
          selected={predicates}
          change={setPredicates}
        />
        {center && (
          <div className="flex flex-wrap items-center gap-2">
            <Chip dot="emerald">中心实体 · {center}</Chip>
            <Action onClick={() => setCenter(undefined)}>返回全局子图</Action>
          </div>
        )}
      </div>
      <MetricStrip className="auto-cols-[minmax(7rem,1fr)] overflow-x-auto">
        <Metric label="节点数">{data?.nodes.length ?? "—"}</Metric>
        <Metric label="关系边数">{data?.edges.length ?? "—"}</Metric>
        <Metric label="匹配三元组总数">{data?.total_triples ?? "—"}</Metric>
        <Metric label="冲突节点数">
          {data?.nodes.filter((node) => (node.open_conflict_count ?? 0) > 0).length ?? "—"}
        </Metric>
      </MetricStrip>
      <div className="xl:flex">
        <div className="min-w-0 flex-1">
          <QueryStatus
            pending={graph.isPending}
            error={graph.error}
            empty={data?.nodes.length === 0}
            onRetry={() => void graph.refetch()}
            filtered={hasFilters}
            onResetFilters={clearFilters}
          />
          {!!data?.nodes.length && (
            <GraphCanvas
              subgraph={data}
              selectedNodeId={node?.id}
              selectedEdgeId={edge?.id}
              conflictTriples={conflictTriples}
              onSelectNode={(node) => setSelection({ kind: "entity", name: node.name, node })}
              onSelectEdge={(edge) =>
                setSelection({
                  kind: "triple",
                  tripleId: edgeTripleId(edge),
                  edge,
                  subject: data.nodes.find((node) => node.id === edge.source)?.name,
                  object: data.nodes.find((node) => node.id === edge.target)?.name,
                })
              }
              onExpandEntity={expand}
            />
          )}
        </div>
        <GraphProvenance
          key={selectionKey}
          selection={inspected}
          data={provenance.data}
          pending={!!provenanceQuery && provenance.isPending}
          error={provenance.error}
          onExpandEntity={expand}
        />
      </div>
    </section>
  )
}

export function GraphPage() {
  const [params] = useSearchParams()
  const entity = params.get("entity")?.trim().slice(0, 256) || undefined
  const triple = params.get("triple")?.trim() || undefined
  const depth = params.get("hops")
  const hops = depth === "1" || depth === "3" ? Number(depth) : 2
  return (
    <GraphWorkbench
      key={JSON.stringify([entity, triple, hops])}
      entity={entity}
      triple={triple}
      hops={hops}
    />
  )
}
