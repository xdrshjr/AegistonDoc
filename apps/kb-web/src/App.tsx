import { Icons } from "@workspace/ui/components/icons"
import { WorkbenchApp, type WorkbenchExtraRoute } from "@workspace/ui/phase2"
import { kbEditors, kbReaders } from "./lib/kb-api"
import { CrawlPage } from "./pages/crawl-page"
import { OverviewExtra } from "./pages/overview-extra"
import { ReviewPage } from "./pages/review-page"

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
] satisfies WorkbenchExtraRoute[]

export function App() {
  return <WorkbenchApp domain="kb" extraRoutes={routes} homeExtra={<OverviewExtra />} />
}
