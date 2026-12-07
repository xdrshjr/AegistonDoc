import { lazy, Suspense } from "react"
import { Icons } from "@workspace/ui/components/icons"
import { WorkbenchApp, type WorkbenchExtraRoute } from "@workspace/ui/workbench"
import { QueryStatus } from "@workspace/ui/workbench/common"
import { kbEditors, kbReaders } from "./lib/kb-api"
import { CrawlPage } from "./pages/crawl-page"
import { OverviewExtra } from "./pages/overview-extra"
import { ReviewPage } from "./pages/review-page"

const GraphPage = lazy(async () => ({ default: (await import("./pages/graph-page")).GraphPage }))
const RetrievePage = lazy(() => import("./pages/retrieve-page"))
const EvalPage = lazy(() => import("./pages/eval-page"))
const ServiceKeysPage = lazy(() => import("./pages/service-keys-page"))

const routes = {
  crawl: {
    path: "/crawl",
    label: "采集与上传",
    icon: Icons.Upload,
    allowSysRoles: kbEditors,
    element: <CrawlPage />,
  },
  review: {
    path: "/review",
    label: "知识审核",
    icon: Icons.Doc,
    allowSysRoles: kbReaders,
    element: <ReviewPage />,
  },
  graph: {
    path: "/graph",
    label: "知识图谱",
    icon: Icons.Graph,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <GraphPage />
      </Suspense>
    ),
  },
  retrieve: {
    path: "/retrieve",
    label: "知识检索",
    icon: Icons.Search,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <RetrievePage />
      </Suspense>
    ),
  },
  eval: {
    path: "/eval",
    label: "质量评测",
    icon: Icons.Chart,
    allowSysRoles: kbReaders,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <EvalPage />
      </Suspense>
    ),
  },
  serviceKeys: {
    path: "/admin/service-keys",
    label: "服务密钥",
    icon: Icons.Key,
    group: "admin",
    allowSysRoles: ["kb_admin"],
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <ServiceKeysPage />
      </Suspense>
    ),
  },
} satisfies Record<string, WorkbenchExtraRoute>

const workbenchRoutes = Object.values(routes)
const shortcutRoutes = [
  routes.review,
  routes.graph,
  routes.retrieve,
  routes.eval,
  routes.serviceKeys,
  routes.crawl,
]

export function App() {
  return (
    <WorkbenchApp
      domain="kb"
      extraRoutes={workbenchRoutes}
      homeExtra={<OverviewExtra routes={shortcutRoutes} />}
    />
  )
}
