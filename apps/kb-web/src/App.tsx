import { lazy, Suspense } from "react"
import { Icons } from "@workspace/ui/components/icons"
import { WorkbenchApp, type WorkbenchExtraRoute } from "@workspace/ui/phase2"
import { QueryStatus } from "@workspace/ui/phase2/common"
import { kbEditors, kbReaders } from "./lib/kb-api"
import { CrawlPage } from "./pages/crawl-page"
import { OverviewExtra } from "./pages/overview-extra"
import { ReviewPage } from "./pages/review-page"

const GraphPage = lazy(async () => ({ default: (await import("./pages/graph-page")).GraphPage }))
const RetrievePage = lazy(() => import("./pages/retrieve-page"))
const EvalPage = lazy(() => import("./pages/eval-page"))
const ServiceKeysPage = lazy(() => import("./pages/service-keys-page"))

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
  {
    path: "/retrieve",
    label: "混合检索与冲突测试",
    icon: Icons.Search,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <RetrievePage />
      </Suspense>
    ),
  },
  {
    path: "/eval",
    label: "Ragas 量化评测看板",
    icon: Icons.Chart,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <EvalPage />
      </Suspense>
    ),
  },
  {
    path: "/admin/service-keys",
    label: "跨系统 Service API Key",
    icon: Icons.Key,
    group: "admin",
    allowSysRoles: ["kb_admin"],
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <ServiceKeysPage />
      </Suspense>
    ),
  },
] satisfies WorkbenchExtraRoute[]

export function App() {
  return <WorkbenchApp domain="kb" extraRoutes={routes} homeExtra={<OverviewExtra />} />
}
