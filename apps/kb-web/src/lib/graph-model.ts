import type { EdgeData, GraphData, NodeData } from "@antv/g6"
import type {
  GraphEdgeItem,
  GraphNodeItem,
  GraphSubgraphResponse,
  Vertex,
} from "@workspace/api-client/kb"

export type GraphSelection =
  | { kind: "entity"; name: string; node?: GraphNodeItem }
  | { kind: "triple"; tripleId?: string; edge?: GraphEdgeItem; subject?: string; object?: string }

export const conflictColor = "#e5484d"
const entityColors = {
  dark: { Metric: "#27b4ad", Algorithm: "#6875e8", Device: "#f59e0b", Literature: "#27a644" },
  light: { Metric: "#149690", Algorithm: "#5e6ad2", Device: "#d97706", Literature: "#1f8a39" },
} satisfies Record<"dark" | "light", Record<Vertex, string>>

export function graphColors(dark: boolean) {
  return {
    entities: entityColors[dark ? "dark" : "light"],
    text: dark ? "#ededf0" : "#16171a",
    secondary: dark ? "#a1a6b0" : "#5e626e",
    edge: dark ? "#62666d" : "#8c909c",
    surface: dark ? "#141519" : "#f8f9fa",
  }
}

export function edgeLabel(edge: GraphEdgeItem) {
  const metric =
    edge.metric_value && [edge.metric_value, edge.metric_unit].filter(Boolean).join(" ")
  return metric && metric.length <= 24 ? `${edge.predicate} · ${metric}` : edge.predicate
}

type VisualSelection = { nodeId?: string; edgeId?: string }

export function graphElementStates(
  subgraph: GraphSubgraphResponse,
  selection?: VisualSelection,
  conflictTriples?: ReadonlySet<string>,
) {
  const states: Record<string, string[]> = Object.create(null)
  for (const node of subgraph.nodes) {
    states[node.id] = node.id === selection?.nodeId ? ["selected"] : []
  }
  for (const edge of subgraph.edges) {
    const statesForEdge = conflictTriples?.has(edge.triple_id ?? edge.id) ? ["conflict"] : []
    if (edge.id === selection?.edgeId) statesForEdge.push("selected")
    states[edge.id] = statesForEdge
  }
  return states
}

export function buildG6GraphData(
  subgraph: GraphSubgraphResponse,
  dark: boolean,
  selection?: VisualSelection,
  conflictTriples?: ReadonlySet<string>,
) {
  const colors = graphColors(dark)
  const states = graphElementStates(subgraph, selection, conflictTriples)
  const nodes = subgraph.nodes.map((node) => {
    const conflicts = node.open_conflict_count ?? 0
    const fill = colors.entities[node.label]
    return {
      id: node.id,
      states: states[node.id],
      style: {
        size: Math.min(38, 18 + 3 * Math.sqrt(Math.max(0, node.degree ?? 0))),
        fill,
        fillOpacity: 0.28,
        stroke: conflicts > 0 ? conflictColor : fill,
        lineWidth: conflicts > 0 ? 2.5 : 1.5,
        labelText: node.name,
        labelFill: colors.text,
        labelFontSize: 12,
        labelPlacement: "bottom",
        labelWordWrap: true,
        labelMaxWidth: 112,
        labelMaxLines: 2,
        badges: conflicts > 0 ? [{ text: String(conflicts), placement: "right-top" }] : [],
        badgePalette: [conflictColor],
        badgeFontFamily: "monospace",
      },
    } satisfies NodeData
  })
  const edges = subgraph.edges.map((edge) => {
    const label = edgeLabel(edge)
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      states: states[edge.id],
      style: {
        stroke: colors.edge,
        lineWidth: 1,
        increasedLineWidthForHitTesting: 8,
        endArrow: true,
        labelText: label,
        labelFill: colors.secondary,
        labelFontFamily: label === edge.predicate ? "sans-serif" : "monospace",
        labelFontSize: 10,
        labelBackground: true,
        labelBackgroundFill: colors.surface,
        labelBackgroundOpacity: 0.9,
      },
    } satisfies EdgeData
  })
  return { nodes, edges } satisfies GraphData
}
