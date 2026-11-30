import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createKbEvalItem,
  deleteKbEvalItem,
  listKbEvalItems,
  updateKbEvalItem,
  type EvalItemInfo,
} from "@workspace/api-client/kb"
import { zCreateEvalItemRequest, zUpdateEvalItemRequest } from "@workspace/api-client/kb/zod"
import { ListGroupHeader, TableCell, TableRow } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Chip, Field, PageControls, QueryStatus } from "@workspace/ui/phase2/common"
import { FormDialog, KbTable, ReviewWrite } from "../components/kb-controls"
import { fieldText, numeric, pageSize, useKbOptions } from "../lib/kb-api"

const list = (text: string) => [
  ...new Set(
    text
      .split(/[,\n]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  ),
]

function parseMetrics(text: string) {
  let value: unknown
  try {
    value = JSON.parse(text.trim() || "{}")
  } catch {
    throw new Error("预期指标必须是有效的 JSON 对象")
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("预期指标必须是有效的 JSON 对象")
  }
  return value
}

type ItemDialog = { kind: "create" } | { kind: "edit" | "delete"; item: EvalItemInfo }

export function EvalItems({
  datasetId,
  refreshDatasets,
}: {
  datasetId: string
  refreshDatasets: () => Promise<void>
}) {
  const options = useKbOptions()
  const cache = useQueryClient()
  const [page, setPage] = useState(1)
  const [dialog, setDialog] = useState<ItemDialog>()
  const queryKey = ["kb", "eval", "items", datasetId] as const
  const items = useQuery({
    queryKey: [...queryKey, page],
    queryFn: async ({ signal }) =>
      (
        await listKbEvalItems({
          ...options,
          signal,
          path: { dataset_id: datasetId },
          query: { page, page_size: pageSize },
        })
      ).data,
  })
  const refresh = () => Promise.all([cache.invalidateQueries({ queryKey }), refreshDatasets()])
  const close = () => setDialog(undefined)
  const edited = dialog?.kind === "edit" ? dialog.item : undefined
  return (
    <>
      <ListGroupHeader>
        <span className="flex-1">黄金评测样本</span>
        <ReviewWrite>
          <Action onClick={() => setDialog({ kind: "create" })}>新建样本</Action>
        </ReviewWrite>
      </ListGroupHeader>
      <QueryStatus
        pending={items.isPending}
        error={items.error}
        empty={items.data?.items.length === 0}
        onRetry={() => void items.refetch()}
      />
      {items.data && items.data.items.length > 0 && (
        <KbTable
          label="黄金评测样本"
          columns={["问题", "参考答案", "预期文献", "预期指标", "标签", "操作"]}
        >
          {items.data.items.map((item) => (
            <TableRow key={item.id}>
              <TableCell className="min-w-40 whitespace-normal">{item.question}</TableCell>
              <TableCell className="min-w-48 whitespace-pre-wrap">{item.ground_truth}</TableCell>
              <TableCell className={"max-w-60 whitespace-normal break-all " + numeric}>
                {item.expected_doc_ids.join(", ") || "—"}
              </TableCell>
              <TableCell className={"max-w-60 whitespace-normal break-all " + numeric}>
                {JSON.stringify(item.expected_metrics)}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {item.tags.map((tag) => (
                    <Chip key={tag}>{tag}</Chip>
                  ))}
                </div>
              </TableCell>
              <TableCell>
                <ReviewWrite>
                  <Action onClick={() => setDialog({ kind: "edit", item })}>编辑</Action>
                  <Action onClick={() => setDialog({ kind: "delete", item })}>删除</Action>
                </ReviewWrite>
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      {items.data && <PageControls page={page} total={items.data.total} change={setPage} />}
      <ReviewWrite>
        {(dialog?.kind === "create" || edited) && (
          <FormDialog
            title={edited ? "编辑评测样本" : "新建样本"}
            close={close}
            save={async (fields) => {
              const body = {
                question: fieldText(fields, "question").trim(),
                ground_truth: fieldText(fields, "ground_truth").trim(),
                expected_doc_ids: list(fieldText(fields, "expected_doc_ids")),
                expected_metrics: parseMetrics(fieldText(fields, "expected_metrics")),
                tags: list(fieldText(fields, "tags")),
              }
              if (edited) {
                await updateKbEvalItem({
                  ...options,
                  path: { item_id: edited.id },
                  body: zUpdateEvalItemRequest.parse(body),
                })
              } else {
                await createKbEvalItem({
                  ...options,
                  path: { dataset_id: datasetId },
                  body: zCreateEvalItemRequest.parse(body),
                })
                setPage(1)
              }
              await refresh()
            }}
          >
            <Field label="问题">
              <Textarea
                name="question"
                defaultValue={edited?.question}
                rows={2}
                required
                maxLength={2000}
              />
            </Field>
            <Field label="参考答案">
              <Textarea
                name="ground_truth"
                defaultValue={edited?.ground_truth}
                rows={3}
                required
                maxLength={4000}
              />
            </Field>
            <Field label="预期文献 ID（换行或逗号分隔）">
              <Textarea
                name="expected_doc_ids"
                defaultValue={edited?.expected_doc_ids.join("\n")}
                className={numeric}
                rows={2}
              />
            </Field>
            <Field label="预期指标（JSON 对象）">
              <Textarea
                name="expected_metrics"
                defaultValue={JSON.stringify(edited?.expected_metrics ?? {}, null, 2)}
                className={numeric}
                rows={3}
              />
            </Field>
            <Field label="标签（换行或逗号分隔）">
              <Textarea name="tags" defaultValue={edited?.tags.join("\n")} rows={2} />
            </Field>
          </FormDialog>
        )}
        {dialog?.kind === "delete" && (
          <FormDialog
            title="删除评测样本"
            description="此操作不可撤销。该黄金评测样本将被永久移除。"
            submit="确认删除"
            destructive
            close={close}
            save={async () => {
              await deleteKbEvalItem({ ...options, path: { item_id: dialog.item.id } })
              if (page > 1 && items.data?.items.length === 1) setPage(page - 1)
              await refresh()
            }}
          >
            <p>确认删除样本「{dialog.item.question}」？</p>
          </FormDialog>
        )}
      </ReviewWrite>
    </>
  )
}
