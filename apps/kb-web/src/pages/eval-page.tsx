import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createKbEvalDataset,
  deleteKbEvalDataset,
  listKbEvalDatasets,
  runKbEvaluation,
  seedDefaultKbEvalDataset,
  updateKbEvalDataset,
  type EvalDatasetInfo,
  type EvalRunInfo,
} from "@workspace/api-client/kb"
import {
  zCreateEvalDatasetRequest,
  zTriggerEvalRunRequest,
  zUpdateEvalDatasetRequest,
} from "@workspace/api-client/kb/zod"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { TabsContent } from "@workspace/ui/components/tabs"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Feedback,
  Field,
  QueryStatus,
  Segments,
  Select,
  useAction,
} from "@workspace/ui/phase2/common"
import { FormDialog, ReviewWrite } from "../components/kb-controls"
import { ChannelToggles, ToggleField, TopK } from "../components/retrieval-fields"
import { fieldText, numeric, useKbOptions } from "../lib/kb-api"
import { collectPages } from "../lib/paginated"
import { EvalDashboard, evalRunsKey } from "./eval-dashboard"
import { EvalItems } from "./eval-items"

const tabs = ["量化看板与报告", "黄金评测样本"]
const datasetsKey = ["kb", "eval", "datasets"] as const

type DatasetDialog =
  | { kind: "create" }
  | { kind: "edit" | "delete" | "run"; dataset: EvalDatasetInfo }

export default function EvalPage() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const seed = useAction()
  const [selected, select] = useState<string>()
  const [dialog, setDialog] = useState<DatasetDialog>()
  const [tab, setTab] = useState(tabs[0])
  const [triggeredRun, setTriggeredRun] = useState<EvalRunInfo>()
  const datasets = useQuery({
    queryKey: datasetsKey,
    queryFn: ({ signal }) =>
      collectPages(
        async (page, page_size) =>
          (await listKbEvalDatasets({ ...options, signal, query: { page, page_size } })).data,
      ),
  })
  const dataset = datasets.data?.find((item) => item.id === selected) ?? datasets.data?.[0]
  const close = () => setDialog(undefined)
  const refreshDatasets = () => cache.invalidateQueries({ queryKey: datasetsKey })
  const saveDataset = async (data: EvalDatasetInfo) => {
    cache.setQueryData<EvalDatasetInfo[]>(datasetsKey, (previous = []) =>
      previous.some((item) => item.id === data.id)
        ? previous.map((item) => (item.id === data.id ? data : item))
        : [data, ...previous],
    )
    select(data.id)
    await refreshDatasets()
  }
  return (
    <>
      <TopbarContent
        actions={
          <>
            <label className="flex items-center gap-1.5 font-medium text-muted-foreground">
              评测集
              <Select
                aria-label="评测集"
                className="h-8 max-w-40"
                value={dataset?.id ?? ""}
                disabled={!dataset}
                onChange={(event) => select(event.target.value)}
              >
                {!dataset && <option value="">暂无评测集</option>}
                {datasets.data?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </label>
            <ReviewWrite>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button size="sm" variant="ghost" />}>
                  管理评测集 <Icons.ChevronDown />
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem
                    disabled={seed.busy}
                    onClick={() =>
                      void seed.run(async () => {
                        const { data } = await seedDefaultKbEvalDataset(options)
                        await saveDataset(data)
                      })
                    }
                  >
                    导入信号处理黄金集
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setDialog({ kind: "create" })}>
                    新建评测集
                  </DropdownMenuItem>
                  {dataset && (
                    <>
                      <DropdownMenuItem onClick={() => setDialog({ kind: "edit", dataset })}>
                        编辑评测集
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setDialog({ kind: "delete", dataset })}>
                        删除评测集
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              {dataset && (
                <Button size="sm" onClick={() => setDialog({ kind: "run", dataset })}>
                  运行评测
                </Button>
              )}
            </ReviewWrite>
          </>
        }
      />
      {dataset && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-1.5 text-xs text-muted-foreground">
          <p>
            {dataset.domain || "—"} · <span className={numeric}>{dataset.item_count}</span> 条样本
          </p>
          {dataset.description && (
            <p className="min-w-0 whitespace-pre-wrap wrap-anywhere">{dataset.description}</p>
          )}
        </div>
      )}
      <Feedback error={seed.error} />
      <QueryStatus
        pending={datasets.isPending}
        error={datasets.error}
        empty={!dataset}
        onRetry={() => void datasets.refetch()}
      />
      <Segments items={tabs} value={tab} change={setTab} variant="topbar">
        <TabsContent value={tabs[0]} className="mt-0 focus-visible:ring-inset">
          {dataset && (
            <EvalDashboard
              key={dataset.id + ":" + (triggeredRun?.id ?? "")}
              datasetId={dataset.id}
              initialRunId={triggeredRun?.dataset_id === dataset.id ? triggeredRun.id : undefined}
            />
          )}
        </TabsContent>
        <TabsContent value={tabs[1]} className="mt-0 focus-visible:ring-inset">
          {dataset && (
            <EvalItems key={dataset.id} datasetId={dataset.id} refreshDatasets={refreshDatasets} />
          )}
        </TabsContent>
      </Segments>
      <ReviewWrite>
        {dialog?.kind === "create" && (
          <DatasetForm
            close={close}
            save={async (fields) => {
              const { data } = await createKbEvalDataset({
                ...options,
                body: zCreateEvalDatasetRequest.parse(fields),
              })
              await saveDataset(data)
            }}
          />
        )}
        {dialog?.kind === "edit" && (
          <DatasetForm
            dataset={dialog.dataset}
            close={close}
            save={async (fields) => {
              const { data } = await updateKbEvalDataset({
                ...options,
                path: { dataset_id: dialog.dataset.id },
                body: zUpdateEvalDatasetRequest.parse(fields),
              })
              await saveDataset(data)
            }}
          />
        )}
        {dialog?.kind === "delete" && (
          <FormDialog
            title="删除评测集"
            description="此操作不可撤销。删除后该评测集及其黄金样本和评测记录将被永久移除。"
            submit="确认删除"
            destructive
            close={close}
            save={async () => {
              const id = dialog.dataset.id
              await deleteKbEvalDataset({ ...options, path: { dataset_id: id } })
              cache.setQueryData<EvalDatasetInfo[]>(datasetsKey, (previous) =>
                previous?.filter((item) => item.id !== id),
              )
              cache.removeQueries({ queryKey: evalRunsKey(id) })
              cache.removeQueries({ queryKey: ["kb", "eval", "items", id] })
              await refreshDatasets()
            }}
          >
            <p>确认删除「{dialog.dataset.name}」及其黄金样本和评测记录？</p>
          </FormDialog>
        )}
        {dialog?.kind === "run" && (
          <FormDialog
            title="运行评测"
            submit="开始评测"
            close={close}
            save={async (fields) => {
              const id = dialog.dataset.id
              const body = zTriggerEvalRunRequest.parse({
                top_k: Number(fields.get("top_k")),
                channels: fields.getAll("channels"),
                use_rerank: fields.has("use_rerank"),
                approved_only: fields.has("approved_only"),
                prefer_ragas: fields.has("prefer_ragas"),
              })
              const { data } = await runKbEvaluation({ ...options, path: { dataset_id: id }, body })
              cache.setQueryData<EvalRunInfo[]>(evalRunsKey(id), (previous = []) => [
                data,
                ...previous.filter((run) => run.id !== data.id),
              ])
              setTriggeredRun(data)
              select(id)
              setTab(tabs[0])
              await Promise.all([
                refreshDatasets(),
                cache.invalidateQueries({ queryKey: evalRunsKey(id) }),
              ])
            }}
          >
            <ChannelToggles />
            <TopK initial={6} max={20} />
            <ToggleField name="use_rerank" label="启用精排" defaultChecked />
            <ToggleField name="approved_only" label="仅已审核" />
            <ToggleField name="prefer_ragas" label="优先使用 Ragas" defaultChecked />
          </FormDialog>
        )}
      </ReviewWrite>
    </>
  )
}

type DatasetFields = { name: string; domain: string; description: string }

function DatasetForm({
  dataset,
  close,
  save,
}: {
  dataset?: EvalDatasetInfo
  close: () => void
  save: (fields: DatasetFields) => Promise<void>
}) {
  return (
    <FormDialog
      title={dataset ? "编辑评测集" : "新建评测集"}
      close={close}
      save={(fields) =>
        save({
          name: fieldText(fields, "name").trim(),
          domain: fieldText(fields, "domain").trim(),
          description: fieldText(fields, "description").trim(),
        })
      }
    >
      <Field label="评测集名称">
        <Input name="name" defaultValue={dataset?.name} required maxLength={128} />
      </Field>
      <Field label="领域">
        <Input name="domain" defaultValue={dataset?.domain ?? "signal_processing"} maxLength={64} />
      </Field>
      <Field label="描述">
        <Textarea
          name="description"
          defaultValue={dataset?.description}
          rows={3}
          maxLength={2000}
        />
      </Field>
    </FormDialog>
  )
}
