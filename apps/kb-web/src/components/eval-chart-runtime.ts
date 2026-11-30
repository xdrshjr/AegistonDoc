import { BarChart, LineChart, RadarChart } from "echarts/charts"
import {
  GridComponent,
  LegendComponent,
  RadarComponent,
  TooltipComponent,
} from "echarts/components"
import { use as register } from "echarts/core"
import { CanvasRenderer } from "echarts/renderers"

register([
  BarChart,
  LineChart,
  RadarChart,
  GridComponent,
  LegendComponent,
  RadarComponent,
  TooltipComponent,
  CanvasRenderer,
])

export { init } from "echarts/core"
