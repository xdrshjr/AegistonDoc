import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router"
import { listKbConflicts, listKbDocuments, listKbTriples } from "@workspace/api-client/kb"
import { PermissionGate } from "@workspace/ui/auth"
import { Icons, IconSlot } from "@workspace/ui/components/icons"
import { ListGroupHeader, ListRow, MetricStrip } from "@workspace/ui/components/table"
import { Metric } from "../components/kb-controls"
import { kbEditors, kbReaders, useKbOptions } from "../lib/kb-api"

function OverviewMetrics() {
  const options = useKbOptions()
  const documents = useQuery({
    queryKey: ["kb", "documents", "total"],
    queryFn: async ({ signal }) =>
      (
        await listKbDocuments({
          ...options,
          signal,
          query: { page_size: 1 },
        })
      ).data?.total ?? null,
  })
  const triples = useQuery({
    queryKey: ["kb", "triples", "pending-total"],
    queryFn: async ({ signal }) =>
      (
        await listKbTriples({
          ...options,
          signal,
          query: { page_size: 1, review_status: "pending" },
        })
      ).data?.total ?? null,
  })
  const conflicts = useQuery({
    queryKey: ["kb", "conflicts", "open-total"],
    queryFn: async ({ signal }) =>
      (
        await listKbConflicts({
          ...options,
          signal,
          query: { page_size: 1, resolution_status: "open" },
        })
      ).data?.total ?? null,
  })
  return (
    <MetricStrip>
      <Metric label="文献总数">{documents.data ?? "—"}</Metric>
      <Metric label="待审核三元组">{triples.data ?? "—"}</Metric>
      <Metric label="未裁决冲突">{conflicts.data ?? "—"}</Metric>
    </MetricStrip>
  )
}

export function OverviewExtra() {
  return (
    <PermissionGate allowSysRoles={kbReaders}>
      <section aria-label="知识库快捷入口">
        <ListGroupHeader>知识库快捷入口</ListGroupHeader>
        <OverviewMetrics />
        <ListRow>
          <div className="flex flex-wrap gap-4 text-[13px] leading-[20px] font-medium">
            <Link to="/review" className="inline-flex items-center gap-2 hover:text-primary">
              <IconSlot>
                <Icons.Doc />
              </IconSlot>
              文献与知识审核 <Icons.ChevronRight />
            </Link>
            <Link to="/graph" className="inline-flex items-center gap-2 hover:text-primary">
              <IconSlot>
                <Icons.Graph />
              </IconSlot>
              知识图谱与溯源 <Icons.ChevronRight />
            </Link>
            <Link to="/retrieve" className="inline-flex items-center gap-2 hover:text-primary">
              <IconSlot>
                <Icons.Search />
              </IconSlot>
              混合检索与冲突测试 <Icons.ChevronRight />
            </Link>
            <Link to="/eval" className="inline-flex items-center gap-2 hover:text-primary">
              <IconSlot>
                <Icons.Chart />
              </IconSlot>
              Ragas 量化评测看板 <Icons.ChevronRight />
            </Link>
            <PermissionGate allowSysRoles={["kb_admin"]}>
              <Link
                to="/admin/service-keys"
                className="inline-flex items-center gap-2 hover:text-primary"
              >
                <IconSlot>
                  <Icons.Key />
                </IconSlot>
                跨系统 Service API Key <Icons.ChevronRight />
              </Link>
            </PermissionGate>
            <PermissionGate allowSysRoles={kbEditors}>
              <Link to="/crawl" className="inline-flex items-center gap-2 hover:text-primary">
                <IconSlot>
                  <Icons.Upload />
                </IconSlot>
                采集与批量上传 <Icons.ChevronRight />
              </Link>
            </PermissionGate>
          </div>
        </ListRow>
      </section>
    </PermissionGate>
  )
}
