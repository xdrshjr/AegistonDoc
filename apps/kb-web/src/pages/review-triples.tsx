import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useSearchParams } from "react-router"
import {
  createKbTriple,
  listKbTriples,
  reviewKbTriple,
  type KbTripleInfo,
} from "@workspace/api-client/kb"
import {
  zCreateKbTriple,
  zEdge,
  zReviewStatus,
  zReviewTriple,
  zVertex,
} from "@workspace/api-client/kb/zod"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { ListGroupHeader, TableCell, TableRow } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Choices,
  Feedback,
  Field,
  PageControls,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/workbench/common"
import { Filter, FormDialog, KbTable, ReviewWrite, Status } from "../components/kb-controls"
import { fieldText, formatBbox, numeric, pageSize, useKbOptions } from "../lib/kb-api"

function TripleForm({
  triple,
  documentId,
  close,
  refresh,
}: {
  triple?: KbTripleInfo
  documentId?: string
  close: () => void
  refresh: () => Promise<void>
}) {
  const options = useKbOptions()
  return (
    <FormDialog
      title={triple ? "编辑三元组" : "补录三元组"}
      close={close}
      submit="保存三元组"
      save={async (fields) => {
        const bboxText = fieldText(fields, "bbox").trim()
        const bbox = bboxText
          ? bboxText.split(",").map((coordinate) => (coordinate.trim() ? Number(coordinate) : NaN))
          : null
        const values = {
          subject_name: fieldText(fields, "subject_name").trim(),
          subject_type: fields.get("subject_type"),
          predicate: fields.get("predicate"),
          object_name: fieldText(fields, "object_name").trim(),
          object_type: fields.get("object_type"),
          metric_value: fieldText(fields, "metric_value").trim() || null,
          metric_unit: fieldText(fields, "metric_unit").trim() || null,
          condition: fieldText(fields, "condition").trim(),
          confidence: Number(fields.get("confidence")),
          page_no: Number(fields.get("page_no")),
          bbox,
        }
        if (triple) {
          const body = zReviewTriple.parse({
            ...values,
            change_reason: fieldText(fields, "change_reason").trim(),
          })
          await reviewKbTriple({ ...options, path: { triple_id: triple.id }, body })
        } else {
          const body = zCreateKbTriple.parse({
            ...values,
            document_id: fieldText(fields, "document_id").trim(),
            chunk_id: fieldText(fields, "chunk_id").trim() || null,
          })
          await createKbTriple({ ...options, body })
        }
        await refresh()
      }}
    >
      {!triple && (
        <>
          <Field label="来源文献 ID">
            <Input name="document_id" className={numeric} defaultValue={documentId} required />
          </Field>
          <Field label="来源切片 ID">
            <Input name="chunk_id" className={numeric} />
          </Field>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="主语">
          <Input name="subject_name" required maxLength={256} defaultValue={triple?.subject_name} />
        </Field>
        <Field label="主语类型">
          <Select name="subject_type" defaultValue={triple?.subject_type}>
            <Choices items={zVertex.options} />
          </Select>
        </Field>
        <div className="col-span-2">
          <Field label="谓词">
            <Select name="predicate" defaultValue={triple?.predicate}>
              <Choices items={zEdge.options} />
            </Select>
          </Field>
        </div>
        <Field label="宾语">
          <Input name="object_name" required maxLength={256} defaultValue={triple?.object_name} />
        </Field>
        <Field label="宾语类型">
          <Select name="object_type" defaultValue={triple?.object_type}>
            <Choices items={zVertex.options} />
          </Select>
        </Field>
        <Field label="指标数值">
          <Input
            name="metric_value"
            className={numeric}
            maxLength={128}
            defaultValue={triple?.metric_value ?? ""}
          />
        </Field>
        <Field label="指标单位">
          <Input
            name="metric_unit"
            className={numeric}
            maxLength={64}
            defaultValue={triple?.metric_unit ?? ""}
          />
        </Field>
        <Field label="来源页码">
          <Input
            name="page_no"
            className={numeric}
            type="number"
            min={1}
            required
            defaultValue={triple?.page_no ?? 1}
          />
        </Field>
        <Field label="置信度">
          <Input
            name="confidence"
            className={numeric}
            type="number"
            min={0}
            max={1}
            step="any"
            required
            defaultValue={triple?.confidence ?? 1}
          />
        </Field>
      </div>
      <Field label="工况">
        <Input
          name="condition"
          className={numeric}
          maxLength={256}
          defaultValue={triple?.condition}
        />
      </Field>
      <Field label="BBox（逗号分隔）">
        <Input
          name="bbox"
          className={numeric}
          placeholder="25, 90, 490, 140"
          defaultValue={triple?.bbox?.join(", ")}
        />
      </Field>
      {triple && (
        <Field label="变更原因">
          <Textarea name="change_reason" maxLength={256} />
        </Field>
      )}
    </FormDialog>
  )
}

export function Triples() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const [params] = useSearchParams()
  const action = useAction()
  const [status, setStatus] = useState<string>()
  const [predicate, setPredicate] = useState<string>()
  const [q, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [editing, setEditing] = useState<KbTripleInfo | "new">()
  const query = {
    review_status: status,
    predicate,
    q: q.trim() || undefined,
    page,
    page_size: pageSize,
  }
  const triples = useQuery({
    queryKey: ["kb", "triples", query],
    queryFn: async ({ signal }) => (await listKbTriples({ ...options, signal, query })).data,
  })
  async function refresh() {
    await Promise.all([
      cache.invalidateQueries({ queryKey: ["kb", "triples"] }),
      cache.invalidateQueries({ queryKey: ["kb", "conflicts"] }),
      cache.invalidateQueries({ queryKey: ["kb", "documents", "detail"] }),
    ])
  }
  function review(id: string, status: "approved" | "rejected") {
    void action.run(async () => {
      const body = zReviewTriple.parse({ review_status: status })
      await reviewKbTriple({ ...options, path: { triple_id: id }, body })
      await refresh()
    })
  }
  const hasFilters = Boolean(q.trim() || status || predicate)
  function clearFilters() {
    setSearch("")
    setStatus(undefined)
    setPredicate(undefined)
    setPage(1)
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 py-1.5">
        <Input
          aria-label="三元组关键词"
          placeholder="搜索三元组"
          type="search"
          className="h-8 w-56 text-[13px] leading-[20px]"
          value={q}
          onChange={(event) => {
            setSearch(event.target.value)
            setPage(1)
          }}
        />
        <Filter
          label="三元组审核状态"
          items={zReviewStatus.options}
          value={status}
          change={(value) => {
            setStatus(value)
            setPage(1)
          }}
        />
        <Filter
          label="谓词"
          items={zEdge.options}
          value={predicate}
          change={(value) => {
            setPredicate(value)
            setPage(1)
          }}
        />
        {hasFilters && (
          <Action size="sm" variant="outline" onClick={clearFilters}>
            清除筛选
          </Action>
        )}
      </div>
      <TopbarContent
        actions={
          <ReviewWrite>
            <Action
              size="sm"
              variant="default"
              disabled={action.busy}
              onClick={() => setEditing("new")}
            >
              <Icons.Plus /> 补录三元组
            </Action>
          </ReviewWrite>
        }
      />
      <ListGroupHeader>
        三元组 <span className={numeric}>{triples.data?.total}</span>
      </ListGroupHeader>
      <Feedback error={action.error} />
      <QueryStatus
        pending={triples.isPending}
        error={triples.error}
        empty={triples.data?.items.length === 0}
        onRetry={() => void triples.refetch()}
        filtered={hasFilters}
        onResetFilters={clearFilters}
      />
      {!!triples.data?.items.length && (
        <KbTable
          label="三元组"
          columns={[
            "主语 → 谓词 → 宾语",
            "指标 / 单位 / 工况",
            "来源页码与 BBox",
            { label: "置信度", numeric: true },
            "AGE 边",
            "审核状态",
            "",
          ]}
        >
          {triples.data.items.map((triple) => (
            <TableRow key={triple.id}>
              <TableCell className="min-w-56">
                {triple.subject_name} <Chip>{triple.subject_type}</Chip> →{" "}
                <span className="font-medium">{triple.predicate}</span> → {triple.object_name}{" "}
                <Chip>{triple.object_type}</Chip>
              </TableCell>
              <TableCell className={numeric}>
                {[triple.metric_value, triple.metric_unit, triple.condition]
                  .filter(Boolean)
                  .join(" · ") || "—"}
              </TableCell>
              <TableCell className={"whitespace-nowrap " + numeric}>
                {formatBbox(triple.page_no ?? 1, triple.bbox)}
              </TableCell>
              <TableCell className={`text-right ${numeric}`}>{triple.confidence ?? 1}</TableCell>
              <TableCell>
                <Chip dot={triple.age_edge_id ? "emerald" : "muted"} mono>
                  {triple.age_edge_id ?? "未同步"}
                </Chip>
              </TableCell>
              <TableCell>
                <Status value={triple.review_status} />
              </TableCell>
              <TableCell>
                <Link
                  to={`/graph?triple=${encodeURIComponent(triple.id)}&entity=${encodeURIComponent(triple.subject_name)}`}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-primary hover:underline"
                >
                  <Icons.Graph /> 图谱溯源
                </Link>
                <ReviewWrite>
                  <div className="flex items-center gap-1">
                    <Action
                      disabled={action.busy || triple.review_status === "approved"}
                      onClick={() => review(triple.id, "approved")}
                    >
                      通过
                    </Action>
                    <Action
                      disabled={action.busy || triple.review_status === "rejected"}
                      onClick={() => review(triple.id, "rejected")}
                    >
                      驳回
                    </Action>
                    <Action disabled={action.busy} onClick={() => setEditing(triple)}>
                      编辑
                    </Action>
                  </div>
                </ReviewWrite>
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      <PageControls page={page} total={triples.data?.total ?? 0} change={setPage} />
      {editing && (
        <ReviewWrite>
          <TripleForm
            triple={editing === "new" ? undefined : editing}
            documentId={params.get("document") ?? undefined}
            close={() => setEditing(undefined)}
            refresh={refresh}
          />
        </ReviewWrite>
      )}
    </>
  )
}
