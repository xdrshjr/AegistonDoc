import { lazy, Suspense } from "react"
import { Icons } from "@workspace/ui/components/icons"
import { WorkbenchApp, type WorkbenchExtraRoute } from "@workspace/ui/phase2"
import { QueryStatus } from "@workspace/ui/phase2/common"
import { kbEditors, kbReaders } from "./lib/kb-api"
import { CrawlPage } from "./pages/crawl-page"
import { OverviewExtra } from "./pages/overview-extra"
import { ReviewPage } from "./pages/review-page"

const GraphPage = lazy(async () => ({ default: (await import("./pages/graph-page")).GraphPage }))

const routes = [
  {
    path: "/crawl",
    label: "采集与批量上传",
    icon: Icons.Upload,
    allowSysRoles: kbEditors,
    element: <CrawlPage />,
  },
  {
    path: "/review",
    label: "文献与知识审核",
    icon: Icons.Doc,
    allowSysRoles: kbReaders,
    element: <ReviewPage />,
  },
  {
    path: "/graph",
    label: "知识图谱与溯源",
    icon: Icons.Graph,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <GraphPage />
      </Suspense>
    ),
  },
] satisfies WorkbenchExtraRoute[]

export function App() {
  return <WorkbenchApp domain="kb" extraRoutes={routes} homeExtra={<OverviewExtra />} />
}
