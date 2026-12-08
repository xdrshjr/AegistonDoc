import { useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type {
  BarSeriesOption,
  LineSeriesOption,
  PieSeriesOption,
  ScatterSeriesOption,
} from "echarts/charts"
import type {
  DataZoomComponentOption,
  GridComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
} from "echarts/components"
import type { ComposeOption, ECharts } from "echarts/core"
import {
  aggregateDataTable,
  type AggregateDataTable,
  type Aggregation,
  type ChartData,
  type ChartType,
  type DataTableDetail,
} from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { useTheme } from "@workspace/ui/components/theme-provider"
import { Feedback, Field, QueryStatus, Select, useAction } from "@workspace/ui/workbench/common"
import { workspaceKeys, type WorkspaceOptions } from "../lib/collab-api"

const chartTypes: Record<ChartType, string> = {
  bar: "柱状图",
  line: "折线图",
  scatter: "散点图",
  pie: "饼图",
  histogram: "直方图",
}
const aggregations: Record<Aggregation, string> = {
  count: "计数",
  sum: "求和",
  mean: "均值",
  median: "中位数",
  min: "最小值",
  max: "最大值",
}

type ChartOption = ComposeOption<
  | BarSeriesOption
  | LineSeriesOption
  | PieSeriesOption
  | ScatterSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
  | DataZoomComponentOption
>

function chartOption(
  data: ChartData,
  request: Pick<AggregateDataTable, "chart_type" | "group_by" | "aggregation">,
  dark: boolean,
): ChartOption {
  const text = dark ? "#ededf0" : "#16171a"
  const muted = dark ? "#a4a9b3" : "#5e626e"
  const line = dark ? "#383b43" : "#d7d9e0"
  const primary = dark ? "#8894ff" : "#5e6ad2"
  const categories = data.categories ?? []
  const scatter = request.chart_type === "scatter"
  const histogram = request.chart_type === "histogram"
  const palette = dark
    ? [primary, "#48c4bf", "#efaa68", "#e69dc7", "#a6bb71"]
    : [primary, "#13867f", "#aa560d", "#a84d80", "#567418"]
  const base = {
    animation: false,
    backgroundColor: dark ? "#101114" : "#ffffff",
    color: palette,
    textStyle: { color: text },
    tooltip: {
      trigger: request.chart_type === "pie" || scatter ? ("item" as const) : ("axis" as const),
      renderMode: "richText" as const,
      backgroundColor: dark ? "#18191e" : "#ffffff",
      borderColor: line,
      textStyle: { color: text },
    },
    legend: {
      type: "scroll" as const,
      top: 8,
      textStyle: { color: text },
      pageTextStyle: { color: text },
    },
  }

  if (request.chart_type === "pie") {
    return {
      ...base,
      series: [
        {
          type: "pie",
          center: ["50%", "57%"],
          radius: ["28%", "66%"],
          label: { show: categories.length <= 12 && data.series.length === 1, color: text },
          stillShowZeroSum: false,
          data: data.series.flatMap((series) =>
            (series.values ?? []).flatMap((value, index) =>
              value == null
                ? []
                : [
                    {
                      name: request.group_by
                        ? series.name + " · " + categories[index]
                        : categories[index],
                      value,
                    },
                  ],
            ),
          ),
        },
      ],
    }
  }

  const zoom = scatter || categories.length > 12
  const axisLabel = { color: muted, hideOverlap: true }
  const series = data.series.map(
    ({ name, values, points }): BarSeriesOption | LineSeriesOption | ScatterSeriesOption => {
      const label = name || (request.aggregation ? aggregations[request.aggregation] : "数据")
      if (scatter) return { type: "scatter", name: label, data: points ?? [], symbolSize: 7 }
      if (request.chart_type === "line")
        return {
          type: "line",
          name: label,
          data: values ?? [],
          showSymbol: categories.length <= 30,
        }
      return {
        type: "bar",
        name: label,
        data: values ?? [],
        barMaxWidth: 44,
        ...(histogram ? { stack: "count", barGap: "0%", barCategoryGap: "0%" } : {}),
      }
    },
  )
  return {
    ...base,
    grid: { top: 48, right: 28, bottom: zoom ? 60 : 34, left: 52, outerBoundsMode: "same" },
    xAxis: scatter
      ? { type: "value", axisLabel, scale: true }
      : { type: "category", data: categories, axisLabel },
    yAxis: { type: "value", axisLabel, scale: scatter, splitLine: { lineStyle: { color: line } } },
    dataZoom: zoom
      ? [{ type: "inside" }, { type: "slider", height: 18, bottom: 8, textStyle: { color: muted } }]
      : [],
    series,
  }
}

function hasCanvas() {
  if (typeof CanvasRenderingContext2D === "undefined") return false
  try {
    return Boolean(document.createElement("canvas").getContext("2d"))
  } catch {
    return false
  }
}

function Chart({
  data,
  request,
  name,
}: {
  data: ChartData
  request: AggregateDataTable
  name: string
}) {
  const container = useRef<HTMLDivElement>(null)
  const chart = useRef<ECharts | null>(null)
  const { dark } = useTheme()
  const [supported] = useState(hasCanvas)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const { chart_type, group_by, aggregation } = request

  useEffect(() => {
    const element = container.current
    if (!element || !supported) return
    let active = true
    let observer: ResizeObserver | undefined
    void import("./data-table-chart-runtime")
      .then(({ init }) => {
        if (!active) return
        function draw() {
          if (!element?.clientWidth || !element.clientHeight) return
          if (!chart.current) {
            chart.current = init(element)
            chart.current.setOption(chartOption(data, { chart_type, group_by, aggregation }, dark))
            setReady(true)
          } else chart.current.resize()
        }
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(draw)
          observer.observe(element)
        }
        draw()
      })
      .catch((failure: unknown) => {
        if (active) setError(failure)
      })
    return () => {
      active = false
      observer?.disconnect()
      chart.current?.dispose()
      chart.current = null
      setReady(false)
    }
  }, [aggregation, chart_type, dark, data, group_by, supported])

  function download() {
    if (!chart.current) return
    const link = document.createElement("a")
    link.href = chart.current.getDataURL({ type: "png", pixelRatio: 2 })
    link.download = name + ".png"
    link.click()
  }

  return (
    <>
      <div
        ref={container}
        aria-label={chartTypes[request.chart_type] + "预览"}
        role="img"
        className="h-[25rem] w-full min-w-0 rounded-md border border-[var(--line-panel)]"
      />
      <Button size="sm" variant="outline" disabled={!ready} onClick={download}>
        导出 PNG
      </Button>
      {!supported && (
        <p className="text-xs text-muted-foreground">当前环境无法绘制图表，可复制下方数据摘要。</p>
      )}
      <Feedback error={error} />
    </>
  )
}

function chartMarkdown(name: string, data: ChartData, request: AggregateDataTable) {
  const escape = (value: string) => value.replace(/[\\|*_#<>]/g, "\\$&").replaceAll(/\r?\n/g, " ")
  const cell = (value: number | null | undefined) =>
    value == null ? "—" : value.toPrecision(7).replace(/(\.\d*?[1-9])0+($|e)|\.0+($|e)/g, "$1$2$3")
  const scatter = request.chart_type === "scatter"
  const head = [
    "系列",
    request.x_column,
    request.y_column ?? (request.aggregation ? aggregations[request.aggregation] : "计数"),
  ]
  const rows = data.series.flatMap((series) =>
    scatter
      ? (series.points ?? []).map(([x, y]) => [series.name || "全部", cell(x), cell(y)])
      : (series.values ?? []).map((value, index) => [
          series.name || "全部",
          data.categories?.[index] ?? "",
          cell(value),
        ]),
  )
  return [
    "### " + escape(name) + " · " + chartTypes[request.chart_type],
    "",
    "匹配 " +
      data.stats.matched_rows +
      " / " +
      data.stats.row_count +
      " 行，显示 " +
      data.stats.displayed_items +
      " 项" +
      (data.stats.truncated ? "（已截取）" : ""),
    "",
    ...[head, head.map(() => "---"), ...rows].map(
      (row) => "| " + row.map(escape).join(" | ") + " |",
    ),
  ].join("\n")
}

export default function DataTableCharts({
  table,
  options,
}: {
  table: DataTableDetail
  options: WorkspaceOptions
}) {
  const [chartType, setChartType] = useState<ChartType>("bar")
  const [x, setX] = useState("")
  const [y, setY] = useState("")
  const [group, setGroup] = useState("")
  const [aggregation, setAggregation] = useState<Aggregation>("count")
  const [bins, setBins] = useState(10)
  const [copied, setCopied] = useState(false)
  const copy = useAction()
  const isNumericX = chartType === "histogram" || chartType === "scatter"
  const needsY = chartType === "scatter" || (chartType !== "histogram" && aggregation !== "count")
  const scalar = table.columns_json.filter(
    ({ dtype }) => !/^(List|Array|Struct|Object)/.test(dtype),
  )
  const numeric = scalar.filter((column) => column.numeric)
  const xColumns = isNumericX ? numeric : scalar
  const selectedX = xColumns.find(({ name }) => name === x)?.name ?? xColumns[0]?.name
  const selectedY = needsY
    ? (numeric.find(({ name }) => name === y)?.name ?? numeric[0]?.name)
    : null
  const selectedGroup = scalar.find(({ name }) => name === group)?.name ?? null
  const request: AggregateDataTable = {
    chart_type: chartType,
    x_column: selectedX ?? "",
    y_column: selectedY,
    group_by: selectedGroup,
    aggregation: chartType === "scatter" ? null : chartType === "histogram" ? "count" : aggregation,
    bins: chartType === "histogram" ? bins : undefined,
    limit: chartType === "scatter" ? 500 : 50,
  }
  const valid = Boolean(selectedX && (!needsY || selectedY))
  const query = useQuery({
    queryKey: [
      ...workspaceKeys(table.workspace_id),
      "data-tables",
      table.id,
      "aggregate",
      table.updated_at,
      request,
    ],
    enabled: valid,
    queryFn: async ({ signal }) =>
      (
        await aggregateDataTable({
          ...options,
          path: { table_id: table.id },
          body: request,
          signal,
        })
      ).data,
  })

  function copySummary(data: ChartData) {
    setCopied(false)
    void copy.run(async () => {
      await navigator.clipboard.writeText(chartMarkdown(table.name, data, request))
      setCopied(true)
    })
  }

  return (
    <section aria-label="图表分析" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="图表类型">
          <Select
            value={chartType}
            onChange={(event) => {
              setChartType(event.target.value as ChartType)
              setCopied(false)
            }}
          >
            {Object.entries(chartTypes).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="X 轴">
          <Select
            value={selectedX ?? ""}
            disabled={!selectedX}
            onChange={(event) => {
              setX(event.target.value)
              setCopied(false)
            }}
          >
            {xColumns.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        {needsY && (
          <Field label="Y 轴">
            <Select
              value={selectedY ?? ""}
              disabled={!selectedY}
              onChange={(event) => {
                setY(event.target.value)
                setCopied(false)
              }}
            >
              {numeric.map(({ name }) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="分组字段">
          <Select
            value={selectedGroup ?? ""}
            onChange={(event) => {
              setGroup(event.target.value)
              setCopied(false)
            }}
          >
            <option value="">无分组</option>
            {scalar.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        {!isNumericX && (
          <Field label="聚合方式">
            <Select
              value={aggregation}
              onChange={(event) => {
                setAggregation(event.target.value as Aggregation)
                setCopied(false)
              }}
            >
              {Object.entries(aggregations).map(([value, label]) => (
                <option value={value} key={value} disabled={!numeric.length && value !== "count"}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {chartType === "histogram" && (
          <Field label="分箱数">
            <Input
              className="w-24"
              type="number"
              min={2}
              max={50}
              defaultValue={bins}
              onChange={(event) => {
                if (event.target.value && event.target.validity.valid) {
                  setBins(event.target.valueAsNumber)
                  setCopied(false)
                }
              }}
            />
          </Field>
        )}
      </div>
      {!valid && <p className="text-xs text-muted-foreground">此图表需要可用的轴字段。</p>}
      <QueryStatus
        pending={query.isFetching}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
      {query.data && !query.data.stats.displayed_items && (
        <p className="text-muted-foreground">当前字段没有可绘制的数据。</p>
      )}
      {query.data && query.data.stats.displayed_items > 0 && (
        <>
          <p className="text-xs text-muted-foreground tabular-nums">
            匹配 {query.data.stats.matched_rows} / {query.data.stats.row_count} 行 · 显示{" "}
            {query.data.stats.displayed_items} 项{query.data.stats.truncated && " · 已截取"}
          </p>
          <Chart data={query.data} request={request} name={table.name} />
          <Button
            className="ml-2"
            size="sm"
            variant="outline"
            disabled={copy.busy}
            onClick={() => copySummary(query.data)}
          >
            复制 Markdown 摘要
          </Button>
          {copied && (
            <span role="status" className="ml-2 text-xs">
              已复制数据摘要
            </span>
          )}
          <Feedback error={copy.error} />
        </>
      )}
    </section>
  )
}
