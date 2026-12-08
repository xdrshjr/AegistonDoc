import { lazy, Suspense } from "react"
import { Link, Navigate } from "react-router"
import { Icons, IconSlot } from "@workspace/ui/components/icons"
import { ListGroupHeader, ListRow } from "@workspace/ui/components/table"
import { WorkbenchApp, type WorkbenchExtraRoute } from "@workspace/ui/workbench"
import { QueryStatus } from "@workspace/ui/workbench/common"

const WorkbenchPage = lazy(() => import("./pages/workbench-page"))
const WorkbenchEditorPage = lazy(() => import("./pages/workbench-editor-page"))
const LibraryPage = lazy(() => import("./pages/library-page"))
const AnalyticsPage = lazy(() => import("./pages/analytics-page"))
const KbConnectionPage = lazy(() => import("./pages/kb-connection-page"))
const routes: WorkbenchExtraRoute[] = [
  {
    path: "/workbench",
    label: "文章编纂",
    icon: Icons.Doc,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <WorkbenchPage />
      </Suspense>
    ),
  },
  {
    path: "/workbench/documents/:docId",
    label: "文章编纂",
    icon: Icons.Doc,
    hidden: true,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <WorkbenchEditorPage />
      </Suspense>
    ),
  },
  {
    path: "/library",
    label: "文献中心",
    icon: Icons.Book,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <LibraryPage />
      </Suspense>
    ),
  },
  {
    path: "/analytics",
    label: "数据分析",
    icon: Icons.Chart,
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <AnalyticsPage />
      </Suspense>
    ),
  },
  {
    path: "/datasets",
    label: "数据分析",
    icon: Icons.Chart,
    hidden: true,
    element: <Navigate to="/analytics" replace />,
  },
  {
    path: "/admin/kb-connection",
    group: "admin",
    label: "知识库连接",
    icon: Icons.Key,
    allowSysRoles: ["sys_admin", "auditor"],
    element: (
      <Suspense fallback={<QueryStatus pending error={null} />}>
        <KbConnectionPage />
      </Suspense>
    ),
  },
]

export function App() {
  return (
    <WorkbenchApp
      domain="collab"
      extraRoutes={routes}
      homeExtra={
        <section aria-label="快捷入口">
          <ListGroupHeader>快捷入口</ListGroupHeader>
          {routes
            .filter((route) => route.group !== "admin" && !route.hidden)
            .map((route) => (
              <ListRow key={route.path}>
                <Link
                  to={route.path}
                  className="inline-flex items-center gap-2 text-[13px] font-medium hover:text-primary"
                >
                  <IconSlot>
                    <route.icon />
                  </IconSlot>
                  {route.label}
                  <Icons.ChevronRight />
                </Link>
              </ListRow>
            ))}
        </section>
      }
    />
  )
}
