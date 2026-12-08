import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createDataTable,
  deleteDataTable,
  getDataTable,
  listDataTables,
  type DataTableInfo,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import { Icons, IconSlot } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import {
  Action,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"
import DataTableCharts from "../components/data-table-charts"
import { DataTableOverview } from "../components/data-table-overview"
import { useWorkspaceOptions, workspaceKeys } from "../lib/collab-api"

const maxUpload = 16 * 1024 * 1024
const number = new Intl.NumberFormat("zh-CN")

function AnalyticsWorkspace({ workspaceId, writable }: { workspaceId: string; writable: boolean }) {
  const options = useWorkspaceOptions(workspaceId)
  const cache = useQueryClient()
  const [selectedId, select] = useState<string>()
  const [uploadOpen, setUploadOpen] = useState(false)
  const [file, setFile] = useState<File>()
  const [deleting, setDeleting] = useState<DataTableInfo>()
  const action = useAction()
  const listKey = [...workspaceKeys(workspaceId), "data-tables"]
  const list = useQuery({
    queryKey: listKey,
    queryFn: async ({ signal }) => (await listDataTables({ ...options, signal })).data,
  })
  const selected = list.data?.find((item) => item.id === selectedId) ?? list.data?.[0]
  const detail = useQuery({
    queryKey: [...listKey, selected?.id, "detail"],
    enabled: Boolean(selected),
    queryFn: async ({ signal }) => {
      if (!selected) throw new Error("请选择数据表")
      return (await getDataTable({ ...options, path: { table_id: selected.id }, signal })).data
    },
  })

  async function saved(item: DataTableInfo) {
    cache.setQueryData<DataTableInfo[]>(listKey, (current) => {
      if (!current) return [item]
      return current.some((record) => record.id === item.id)
        ? current.map((record) => (record.id === item.id ? item : record))
        : [item, ...current]
    })
    select(item.id)
    await cache.invalidateQueries({ queryKey: listKey })
  }

  function upload(form: HTMLFormElement) {
    if (!writable) return
    const fields = new FormData(form)
    void action.run(async () => {
      if (!file?.size) throw new Error("请选择数据文件")
      if (file.size > maxUpload) throw new Error("文件大小不能超过 16 MiB")
      const { data } = await createDataTable({
        ...options,
        body: {
          file,
          name: String(fields.get("name") ?? "").trim() || null,
          description: String(fields.get("description") ?? "").trim() || null,
        },
      })
      setUploadOpen(false)
      await saved(data)
    })
  }

  function confirmDelete(item: DataTableInfo) {
    if (!writable) return
    void action.run(async () => {
      await deleteDataTable({ ...options, path: { table_id: item.id } })
      setDeleting(undefined)
      cache.removeQueries({ queryKey: [...listKey, item.id] })
      cache.setQueryData<DataTableInfo[]>(listKey, (current) =>
        current?.filter(({ id }) => id !== item.id),
      )
      await cache.invalidateQueries({ queryKey: listKey })
    })
  }

  return (
    <div
      aria-label="数据分析"
      className="grid h-full min-w-0 grid-rows-[auto_1fr] text-sm lg:grid-cols-[15rem_minmax(0,1fr)] lg:grid-rows-1"
    >
      <aside
        aria-label="数据表列表"
        className="min-w-0 border-b border-[var(--line-panel)] lg:overflow-auto lg:border-r lg:border-b-0"
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--line-panel)] px-3 py-2.5">
          <h1 className="text-sm font-semibold">数据表</h1>
          {writable && (
            <Button
              size="sm"
              onClick={() => {
                action.reset()
                setFile(undefined)
                setUploadOpen(true)
              }}
            >
              <IconSlot>
                <Icons.Plus />
              </IconSlot>
              上传表格
            </Button>
          )}
        </div>
        <div className="max-h-48 overflow-auto p-2 lg:max-h-none">
          <QueryStatus
            pending={list.isPending}
            error={list.error}
            empty={list.isSuccess && !list.data.length}
            emptyMessage="当前空间没有数据表，可上传 CSV、XLSX 等表格文件进行清洗与出图"
            onRetry={() => void list.refetch()}
          />
          <ul className="space-y-1">
            {list.data?.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  aria-current={item.id === selected?.id}
                  onClick={() => select(item.id)}
                  className="w-full rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-current:bg-sidebar-accent"
                >
                  <span className="block truncate font-medium">{item.name}</span>
                  <span className="block text-xs text-muted-foreground tabular-nums">
                    {item.file_format.toUpperCase()} ·{" "}
                    {item.row_count == null ? "—" : number.format(item.row_count)} 行 ·{" "}
                    {item.columns_json.length} 列
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </aside>
      <section aria-label="数据表详情" className="min-h-0 min-w-0 overflow-auto">
        {selected ? (
          <>
            <header className="flex items-start justify-between gap-4 border-b border-[var(--line-panel)] px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-xl leading-7 font-semibold break-words">{selected.name}</h2>
                {selected.description && (
                  <p className="mt-1 text-xs break-words text-muted-foreground">
                    {selected.description}
                  </p>
                )}
              </div>
              {writable && (
                <Action
                  onClick={() => {
                    action.reset()
                    setDeleting(selected)
                  }}
                >
                  删除数据表
                </Action>
              )}
            </header>
            <QueryStatus
              pending={detail.isPending}
              error={detail.error}
              onRetry={() => void detail.refetch()}
            />
            {detail.data && (
              <Tabs key={selected.id} defaultValue="overview">
                <div className="border-b border-[var(--line-panel)] px-4">
                  <TabsList variant="topbar">
                    <TabsTrigger variant="topbar" value="overview">
                      数据概览与清洗
                    </TabsTrigger>
                    <TabsTrigger variant="topbar" value="charts">
                      图表看板
                    </TabsTrigger>
                  </TabsList>
                </div>
                <TabsContent value="overview" className="min-w-0 p-4" keepMounted>
                  <DataTableOverview
                    table={detail.data}
                    options={options}
                    writable={writable}
                    onSaved={saved}
                  />
                </TabsContent>
                <TabsContent value="charts" className="min-w-0 p-4">
                  <DataTableCharts table={detail.data} options={options} />
                </TabsContent>
              </Tabs>
            )}
          </>
        ) : (
          list.isSuccess && (
            <QueryStatus
              pending={false}
              error={null}
              empty
              emptyMessage="选择工作空间中的数据表开始清洗分析与出图"
            />
          )
        )}
      </section>
      {writable && uploadOpen && (
        <Modal
          title="上传表格"
          description="选择 CSV、JSON、Parquet 或 XLSX 文件，单个文件最多 16 MiB。"
          close={() => {
            if (!action.busy) setUploadOpen(false)
          }}
        >
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault()
              upload(event.currentTarget)
            }}
          >
            <Field label="数据文件">
              <Input
                type="file"
                accept=".csv,.json,.parquet,.xlsx"
                required
                onChange={(event) => setFile(event.target.files?.[0])}
              />
            </Field>
            <Field label="名称（可选）">
              <Input name="name" maxLength={255} />
            </Field>
            <Field label="描述（可选）">
              <Input name="description" maxLength={4000} />
            </Field>
            <Feedback error={action.error} />
            <Button type="submit" size="sm" disabled={action.busy}>
              上传
            </Button>
          </form>
        </Modal>
      )}
      {writable && deleting && (
        <Modal
          title="删除数据表"
          description={<>确定删除「{deleting.name}」？此操作会移除该数据表及其文件。</>}
          close={() => {
            if (!action.busy) setDeleting(undefined)
          }}
        >
          <Feedback error={action.error} />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={action.busy}
              onClick={() => confirmDelete(deleting)}
            >
              确认删除
            </Button>
            <Action disabled={action.busy} onClick={() => setDeleting(undefined)}>
              取消
            </Action>
          </div>
        </Modal>
      )}
    </div>
  )
}

export default function AnalyticsPage() {
  const { store } = useAuthClient()
  const workspaceId = store((state) => state.currentWorkspaceId)
  const user = store((state) => state.user)
  const workspace = user?.workspaces?.find((space) => space.id === workspaceId)
  if (!workspace || !user)
    return <QueryStatus pending={false} error={null} empty emptyMessage="请选择工作空间" />
  return (
    <AnalyticsWorkspace
      key={user.id + ":" + workspace.id + ":" + workspace.ws_role}
      workspaceId={workspace.id}
      writable={workspace.ws_role === "ws_owner" || workspace.ws_role === "ws_editor"}
    />
  )
}
