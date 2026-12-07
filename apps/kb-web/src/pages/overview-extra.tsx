import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router"
import { listKbConflicts, listKbDocuments, listKbTriples } from "@workspace/api-client/kb"
import { PermissionGate } from "@workspace/ui/auth"
import { Icons, IconSlot } from "@workspace/ui/components/icons"
import { ListGroupHeader, ListRow, MetricStrip } from "@workspace/ui/components/table"
import type { WorkbenchNavItem } from "@workspace/ui/workbench"
import { Metric } from "../components/kb-controls"
import { kbReaders, useKbOptions } from "../lib/kb-api"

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

export function OverviewExtra({ routes }: { routes: readonly WorkbenchNavItem[] }) {
  return (
    <PermissionGate allowSysRoles={kbReaders}>
      <section aria-label="快捷入口">
        <ListGroupHeader>快捷入口</ListGroupHeader>
        <OverviewMetrics />
        <ListRow>
          <div className="flex flex-wrap gap-4 text-[13px] leading-[20px] font-medium">
            {routes.map(({ path, label, icon: Icon, allowSysRoles }) => (
              <PermissionGate key={path} allowSysRoles={allowSysRoles}>
                <Link to={path} className="inline-flex items-center gap-2 hover:text-primary">
                  <IconSlot>
                    <Icon />
                  </IconSlot>
                  {label} <Icons.ChevronRight />
                </Link>
              </PermissionGate>
            ))}
          </div>
        </ListRow>
      </section>
    </PermissionGate>
  )
}
