import { useEffect, useEffectEvent, useRef, useState } from "react"
import type { Graph, IElementEvent } from "@antv/g6"
import type { GraphEdgeItem, GraphNodeItem, GraphSubgraphResponse } from "@workspace/api-client/kb"
import { Icons } from "@workspace/ui/components/icons"
import { ListGroupHeader, ListRow } from "@workspace/ui/components/table"
import { useTheme } from "@workspace/ui/components/theme-provider"
import { Action, Chip } from "@workspace/ui/workbench/common"
import { hasCanvas2D } from "../lib/canvas"
import {
  buildG6GraphData,
  conflictColor,
  edgeLabel,
  graphColors,
  graphElementStates,
} from "../lib/graph-model"

type GraphCanvasProps = {
  subgraph: GraphSubgraphResponse
  selectedNodeId?: string
  selectedEdgeId?: string
  conflictTriples: ReadonlySet<string>
  onSelectNode: (node: GraphNodeItem) => void
  onSelectEdge: (edge: GraphEdgeItem) => void
  onExpandEntity: (name: string) => void
}

export function GraphCanvas({
  subgraph,
  selectedNodeId,
  selectedEdgeId,
  conflictTriples,
  onSelectNode,
  onSelectEdge,
  onExpandEntity,
}: GraphCanvasProps) {
  const { dark } = useTheme()
  const [supported] = useState(hasCanvas2D)
  const [layoutVersion, setLayoutVersion] = useState(0)
  const [graph, setGraph] = useState<Graph>()
  const [failed, setFailed] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const { entities } = graphColors(dark)

  const selectNode = useEffectEvent(onSelectNode)
  const selectEdge = useEffectEvent(onSelectEdge)
  const expandEntity = useEffectEvent(onExpandEntity)

  useEffect(() => {
    if (!supported || !container.current) return
    const host = container.current
    const target = document.createElement("div")
    host.append(target)
    let instance: Graph | undefined
    let observer: ResizeObserver | undefined
    let disposed = false
    setGraph(undefined)
    setFailed(false)

    async function draw() {
      const { Graph } = await import("@antv/g6")
      if (disposed) return
      const { entities, surface } = graphColors(dark)
      const nodes = new Map(subgraph.nodes.map((node) => [node.id, node]))
      const edges = new Map(subgraph.edges.map((edge) => [edge.id, edge]))
      const next = new Graph({
        container: target,
        width: host.clientWidth,
        height: host.clientHeight,
        data: buildG6GraphData(subgraph, dark),
        animation: false,
        autoFit: "view",
        padding: 32,
        zoomRange: [0.1, 4],
        layout: {
          type: "d3-force",
          iterations: 180,
          link: { distance: 132 },
          collide: { radius: 38 },
          manyBody: { strength: -150 },
        },
        node: {
          style: { cursor: "pointer" },
          state: {
            selected: {
              halo: true,
              haloStroke: entities.Metric,
              haloLineWidth: 11,
              haloStrokeOpacity: 0.45,
            },
          },
        },
        edge: {
          style: { cursor: "pointer" },
          state: {
            conflict: { stroke: conflictColor, labelFill: conflictColor, lineWidth: 1.75 },
            selected: {
              stroke: entities.Metric,
              labelFill: entities.Metric,
              labelBackgroundFill: surface,
              lineWidth: 2.8,
            },
          },
        },
        behaviors: ["drag-canvas", "zoom-canvas", "drag-element"],
        transforms: [{ type: "process-parallel-edges", mode: "bundle", distance: 24 }],
      })
      instance = next
      next.on("node:click", (event: IElementEvent) => {
        const node = nodes.get(event.target.id)
        if (node) selectNode(node)
      })
      next.on("node:dblclick", (event: IElementEvent) => {
        const node = nodes.get(event.target.id)
        if (node) expandEntity(node.name)
      })
      next.on("edge:click", (event: IElementEvent) => {
        const edge = edges.get(event.target.id)
        if (edge) selectEdge(edge)
      })
      await next.render()
      if (disposed) return
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          if (!disposed && host.clientWidth && host.clientHeight) {
            next.setSize(host.clientWidth, host.clientHeight)
          }
        })
        observer.observe(host)
      }
      setGraph(next)
    }

    function release() {
      observer?.disconnect()
      try {
        instance?.destroy()
      } catch {
        // G6 may still be initializing its rendering layers.
      } finally {
        instance = undefined
        target.remove()
      }
    }

    void draw().catch(() => {
      if (!disposed) {
        release()
        setFailed(true)
      }
    })
    return () => {
      disposed = true
      release()
    }
  }, [subgraph, dark, supported, layoutVersion])

  useEffect(() => {
    if (!graph || graph.destroyed) return
    const states = graphElementStates(
      subgraph,
      { nodeId: selectedNodeId, edgeId: selectedEdgeId },
      conflictTriples,
    )
    const updates = Object.fromEntries(
      Object.entries(states).filter(
        ([id, state]) => graph.getElementState(id).join() !== state.join(),
      ),
    )
    if (Object.keys(updates).length) {
      void graph.setElementState(updates, false).catch(() => {
        if (!graph.destroyed) setFailed(true)
      })
    }
  }, [graph, subgraph, selectedNodeId, selectedEdgeId, conflictTriples])

  function control(run: (graph: Graph) => Promise<void>) {
    if (!graph || graph.destroyed) return
    void run(graph).catch(() => {
      if (!graph.destroyed) setFailed(true)
    })
  }

  const names = new Map(subgraph.nodes.map((node) => [node.id, node.name]))
  return (
    <div>
      <div
        role="group"
        aria-label="图谱画布工具"
        className="flex flex-wrap items-center gap-1 border-b border-[var(--line-subtle)] px-4 py-1"
      >
        <Action disabled={!graph} onClick={() => control((graph) => graph.zoomBy(1.2, false))}>
          放大
        </Action>
        <Action disabled={!graph} onClick={() => control((graph) => graph.zoomBy(1 / 1.2, false))}>
          缩小
        </Action>
        <Action
          disabled={!graph}
          onClick={() => control((graph) => graph.fitView(undefined, false))}
        >
          适配画布
        </Action>
        <Action disabled={!supported} onClick={() => setLayoutVersion((version) => version + 1)}>
          <Icons.Refresh /> 重排布局
        </Action>
      </div>
      {supported && (
        <div
          ref={container}
          aria-hidden="true"
          className={
            failed
              ? "hidden"
              : "h-[clamp(22rem,58vh,54rem)] overflow-hidden bg-[radial-gradient(var(--line-control)_1px,transparent_1px)] bg-[size:20px_20px]"
          }
        />
      )}
      {(!supported || failed) && (
        <p
          role="status"
          className="px-4 py-4 text-[13px] leading-[20px] text-[var(--fg-secondary)]"
        >
          图谱画布不可用，可通过节点与关系索引浏览。
        </p>
      )}
      <div
        aria-label="图例"
        className="flex flex-wrap items-center gap-x-4 gap-y-1 border-y border-[var(--line-subtle)] px-4 py-2 text-[12px] leading-[18px] text-[var(--fg-secondary)]"
      >
        {Object.entries(entities).map(([label, color]) => (
          <span key={label} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="size-2 rounded-full"
              style={{ backgroundColor: color }}
            />
            {label}
          </span>
        ))}
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-2.5 rounded-full border-2"
            style={{ borderColor: conflictColor }}
          />
          未裁决冲突
        </span>
      </div>
      <details open>
        <summary className="cursor-pointer bg-[var(--bg-subtle)] px-4 py-2 text-[13px] leading-[20px] font-medium focus-visible:outline-ring">
          节点与关系索引
        </summary>
        <div className="grid max-h-64 overflow-auto sm:grid-cols-2 sm:divide-x sm:divide-[var(--line-subtle)]">
          <div className="min-w-0">
            <ListGroupHeader>节点</ListGroupHeader>
            {subgraph.nodes.map((node) => (
              <ListRow key={node.id} className="gap-1 px-3">
                <Action
                  aria-pressed={node.id === selectedNodeId}
                  aria-label={`${node.name} · ${node.label}${node.open_conflict_count ? ` · ${node.open_conflict_count} 个未裁决冲突` : ""}`}
                  className="h-auto min-w-0 justify-start py-1 whitespace-normal aria-pressed:text-primary"
                  onClick={() => onSelectNode(node)}
                >
                  <span className="break-all text-left">{node.name}</span>
                  <Chip>{node.label}</Chip>
                  {!!node.open_conflict_count && (
                    <Chip dot="rose" mono>
                      {node.open_conflict_count}
                    </Chip>
                  )}
                </Action>
                <Action aria-label={`展开 ${node.name}`} onClick={() => onExpandEntity(node.name)}>
                  展开
                </Action>
              </ListRow>
            ))}
          </div>
          <div className="min-w-0">
            <ListGroupHeader>关系</ListGroupHeader>
            {subgraph.edges.map((edge) => (
              <ListRow key={edge.id} className="px-3">
                <Action
                  aria-pressed={edge.id === selectedEdgeId}
                  className="h-auto min-w-0 justify-start py-1 text-left whitespace-normal aria-pressed:text-primary"
                  onClick={() => onSelectEdge(edge)}
                >
                  <span className="break-all">
                    {names.get(edge.source) ?? edge.source} → {edgeLabel(edge)} →{" "}
                    {names.get(edge.target) ?? edge.target}
                  </span>
                </Action>
              </ListRow>
            ))}
          </div>
        </div>
      </details>
    </div>
  )
}
