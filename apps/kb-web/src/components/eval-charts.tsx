import { useEffect, useRef, useState } from "react"
import type { BarSeriesOption, LineSeriesOption } from "echarts/charts"
import type {
  GridComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
} from "echarts/components"
import type { ComposeOption, ECharts } from "echarts/core"
import type { EvalRunInfo } from "@workspace/api-client/kb"
import { hasCanvas2D } from "../lib/canvas"

export const evalMetrics = [
  ["recall", "Recall"],
  ["precision", "Precision"],
  ["faithfulness", "Faithfulness"],
  ["citation_traceability", "Citation Traceability"],
] as const

type ChartOption = ComposeOption<
  | BarSeriesOption
  | LineSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
>

const mono =
  '"Geist Mono Variable", "Geist Mono", "SFMono-Regular", Consolas, "Liberation Mono", "Noto Sans SC Variable", "Noto Sans SC", monospace'
const percent = (value: number | null) => (value == null ? null : Math.round(value * 10000) / 100)

function chartColors(dark: boolean) {
  return dark
    ? {
        foreground: "#ededf0",
        secondary: "#8a8f98",
        panel: "#18191e",
        line: "rgba(255,255,255,0.10)",
        grid: "rgba(255,255,255,0.072)",
        series: ["#27b4ad", "#8aa0e8", "#27a644", "#e79ac2", "#f59e0b"],
      }
    : {
        foreground: "#16171a",
        secondary: "#5e626e",
        panel: "#ffffff",
        line: "rgba(15,17,26,0.12)",
        grid: "rgba(15,17,26,0.085)",
        series: ["#149690", "#5e6ad2", "#27a644", "#ab4a80", "#b36912"],
      }
}

function percentAxis(colors: ReturnType<typeof chartColors>) {
  return {
    type: "value" as const,
    min: 0,
    max: 100,
    axisLabel: { color: colors.secondary, fontFamily: mono, formatter: "{value}%" },
    splitLine: { lineStyle: { color: colors.grid } },
  }
}

function axisTooltip(colors: ReturnType<typeof chartColors>) {
  return {
    trigger: "axis" as const,
    renderMode: "richText" as const,
    backgroundColor: colors.panel,
    borderColor: colors.line,
    textStyle: { color: colors.foreground, fontFamily: mono, fontSize: 12 },
  }
}

export function buildEvalMetricChartOption(run: EvalRunInfo, dark: boolean) {
  const colors = chartColors(dark)
  return {
    color: colors.series,
    animation: false,
    grid: { top: 12, left: 14, right: 24, bottom: 16, outerBoundsMode: "same" },
    tooltip: {
      ...axisTooltip(colors),
      valueFormatter: (value) => (value == null || value === "-" ? "—" : value + "%"),
    },
    xAxis: percentAxis(colors),
    yAxis: {
      type: "category",
      inverse: true,
      data: evalMetrics.map(([, label]) => label),
      axisTick: { show: false },
      axisLine: { lineStyle: { color: colors.line } },
      axisLabel: { color: colors.foreground, fontSize: 11, formatter: "{value}" },
    },
    series: [
      {
        type: "bar",
        name: "得分",
        barMaxWidth: 18,
        data: evalMetrics.map(([key], index) => ({
          value: percent(run[key]),
          itemStyle: { color: colors.series[index] },
        })),
      },
    ],
  } satisfies ChartOption
}

export function buildEvalTrendChartOption(runs: readonly EvalRunInfo[], dark: boolean) {
  const colors = chartColors(dark)
  const completed = runs
    .filter((run) => run.status === "succeeded")
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))
  return {
    color: colors.series,
    animation: false,
    grid: { top: 16, left: 16, right: 16, bottom: 60, outerBoundsMode: "same" },
    legend: { bottom: 0, textStyle: { color: colors.foreground, fontSize: 11 } },
    tooltip: axisTooltip(colors),
    xAxis: {
      type: "category",
      boundaryGap: completed.length <= 1,
      data: completed.map(
        (run) => run.created_at.slice(0, 16).replace("T", " ") + " · " + run.id.slice(0, 8),
      ),
      axisLabel: {
        color: colors.secondary,
        fontFamily: mono,
        hideOverlap: true,
        formatter: (label) => label.slice(5, 16),
      },
      axisLine: { lineStyle: { color: colors.line } },
    },
    yAxis: [
      percentAxis(colors),
      {
        type: "value",
        position: "right",
        min: 0,
        axisLabel: { color: colors.secondary, fontFamily: mono, formatter: "{value} ms" },
        splitLine: { show: false },
      },
    ],
    series: [
      ...evalMetrics.map(([key, label]) => ({
        name: label,
        type: "line" as const,
        yAxisIndex: 0,
        showSymbol: true,
        symbolSize: 6,
        data: completed.map((run) => percent(run[key])),
        tooltip: {
          valueFormatter: (value: unknown) => (typeof value === "number" ? value + "%" : "—"),
        },
      })),
      {
        name: "P95 延迟 (ms)",
        type: "line",
        yAxisIndex: 1,
        showSymbol: true,
        symbolSize: 6,
        data: completed.map((run) => run.p95_latency_ms),
        tooltip: { valueFormatter: (value) => (typeof value === "number" ? value + " ms" : "—") },
      },
    ],
  } satisfies ChartOption
}

export function EChart({
  option,
  label,
  className,
}: {
  option: ChartOption
  label: string
  className?: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const latest = useRef(option)
  const chart = useRef<ECharts>(null)
  const [supported] = useState(hasCanvas2D)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    latest.current = option
    chart.current?.setOption(option, { notMerge: true })
  }, [option])

  useEffect(() => {
    const node = host.current
    if (!node) return
    let disposed = false
    let observer: ResizeObserver | undefined
    const resize = () => chart.current?.resize()
    const dispose = () => {
      observer?.disconnect()
      window.removeEventListener("resize", resize)
      chart.current?.dispose()
      chart.current = null
    }
    void import("./eval-chart-runtime")
      .then(({ init }) => {
        if (disposed) return
        chart.current = init(node, undefined, { renderer: "canvas" })
        chart.current.setOption(latest.current, { notMerge: true })
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(resize)
          observer.observe(node)
        } else {
          window.addEventListener("resize", resize)
        }
      })
      .catch(() => {
        if (!disposed) {
          dispose()
          setFailed(true)
        }
      })
    return () => {
      disposed = true
      dispose()
    }
  }, [])

  return (
    <figure className={className}>
      <figcaption className="px-4 pt-3 text-[13px] leading-[20px] font-medium">{label}</figcaption>
      {supported && !failed ? (
        <div ref={host} role="img" aria-label={label} className="h-64 w-full" />
      ) : (
        <p role="status" className="px-4 py-6 text-[var(--fg-secondary)]">
          图表不可用，可查阅上方指标与下方明细。
        </p>
      )}
    </figure>
  )
}
