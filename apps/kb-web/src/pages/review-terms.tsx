import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createKbGlossaryTerm,
  deleteKbGlossaryTerm,
  listKbConflicts,
  listKbGlossaryTerms,
  resolveKbConflict,
  updateKbGlossaryTerm,
  type KbConflictInfo,
  type KbGlossaryTermInfo,
} from "@workspace/api-client/kb"
import {
  zCreateKbGlossaryTerm,
  zResolveKbConflict,
  zUpdateKbGlossaryTerm,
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
  Field,
  PageControls,
  QueryStatus,
  Select,
} from "@workspace/ui/workbench/common"
import { Filter, FormDialog, KbTable, ReviewWrite, Status } from "../components/kb-controls"
import { fieldText, numeric, pageSize, useKbOptions } from "../lib/kb-api"

const categories = ["metric", "algorithm", "device", "standard", "concept"]
const resolutionStatuses = ["open", "resolved", "dismissed"]

function TermForm({
  term,
  close,
  refresh,
}: {
  term?: KbGlossaryTermInfo
  close: () => void
  refresh: () => Promise<void>
}) {
  const options = useKbOptions()
  const termCategories =
    term && !categories.includes(term.category) ? [...categories, term.category] : categories
  return (
    <FormDialog
      title={term ? "编辑术语" : "新建术语"}
      close={close}
      submit="保存术语"
      save={async (fields) => {
        const values = {
          canonical_name: fieldText(fields, "canonical_name").trim(),
          aliases: fieldText(fields, "aliases")
            .split(/\r?\n/)
            .map((alias) => alias.trim())
            .filter(Boolean),
          category: fields.get("category"),
          unit: fieldText(fields, "unit").trim(),
          description: fieldText(fields, "description").trim(),
        }
        if (term) {
          const body = zUpdateKbGlossaryTerm.parse({
            ...values,
            change_reason: fieldText(fields, "change_reason").trim(),
          })
          await updateKbGlossaryTerm({ ...options, path: { term_id: term.id }, body })
        } else {
          const body = zCreateKbGlossaryTerm.parse(values)
          await createKbGlossaryTerm({ ...options, body })
        }
        await refresh()
      }}
    >
      <Field label="规范词">
        <Input name="canonical_name" required maxLength={128} defaultValue={term?.canonical_name} />
      </Field>
      <Field label="别名（每行一项）">
        <Textarea name="aliases" defaultValue={term?.aliases?.join("\n")} />
      </Field>
      <Field label="分类">
        <Select name="category" defaultValue={term?.category}>
          <Choices items={termCategories} />
        </Select>
      </Field>
      <Field label="单位">
        <Input name="unit" maxLength={64} defaultValue={term?.unit} />
      </Field>
      <Field label="说明">
        <Textarea name="description" defaultValue={term?.description} />
      </Field>
      {term && (
        <Field label="变更原因">
          <Textarea name="change_reason" maxLength={256} />
        </Field>
      )}
    </FormDialog>
  )
}

export function Glossary() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const [category, setCategory] = useState<string>()
  const [q, setSearch] = useState("")
  const [page, setPage] = useState(1)
  const [editing, setEditing] = useState<KbGlossaryTermInfo | "new">()
  const [deleting, setDeleting] = useState<KbGlossaryTermInfo>()
  const query = { category, q: q.trim() || undefined, page, page_size: pageSize }
  const terms = useQuery({
    queryKey: ["kb", "glossary", query],
    queryFn: async ({ signal }) => (await listKbGlossaryTerms({ ...options, signal, query })).data,
  })
  const refresh = () => cache.invalidateQueries({ queryKey: ["kb", "glossary"] })
  const hasFilters = Boolean(q.trim() || category)
  function clearFilters() {
    setSearch("")
    setCategory(undefined)
    setPage(1)
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 py-1.5">
        <Input
          aria-label="术语关键词"
          placeholder="搜索规范词或别名"
          className="h-8 w-56 text-[13px] leading-[20px]"
          type="search"
          value={q}
          onChange={(event) => {
            setSearch(event.target.value)
            setPage(1)
          }}
        />
        <Filter
          label="术语分类"
          items={categories}
          value={category}
          change={(value) => {
            setCategory(value)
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
            <Action size="sm" variant="default" onClick={() => setEditing("new")}>
              <Icons.Plus /> 新建术语
            </Action>
          </ReviewWrite>
        }
      />
      <ListGroupHeader>
        术语词典 <span className={numeric}>{terms.data?.total}</span>
      </ListGroupHeader>
      <QueryStatus
        pending={terms.isPending}
        error={terms.error}
        empty={terms.data?.items.length === 0}
        onRetry={() => void terms.refetch()}
        filtered={hasFilters}
        onResetFilters={clearFilters}
      />
      {!!terms.data?.items.length && (
        <KbTable label="术语词典" columns={["规范词", "别名", "分类", "单位", "说明", ""]}>
          {terms.data.items.map((term) => (
            <TableRow key={term.id}>
              <TableCell className="font-medium">{term.canonical_name}</TableCell>
              <TableCell>{term.aliases?.join(" · ") || "—"}</TableCell>
              <TableCell>
                <Chip dot="accent">{term.category}</Chip>
              </TableCell>
              <TableCell>{term.unit || "—"}</TableCell>
              <TableCell className="min-w-32 whitespace-pre-wrap">
                {term.description || "—"}
              </TableCell>
              <TableCell>
                <ReviewWrite>
                  <div className="flex items-center gap-1">
                    <Action onClick={() => setEditing(term)}>编辑</Action>
                    <Action onClick={() => setDeleting(term)}>删除</Action>
                  </div>
                </ReviewWrite>
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      <PageControls page={page} total={terms.data?.total ?? 0} change={setPage} />
      <ReviewWrite>
        {editing && (
          <TermForm
            term={editing === "new" ? undefined : editing}
            close={() => setEditing(undefined)}
            refresh={refresh}
          />
        )}
        {deleting && (
          <FormDialog
            title="删除术语"
            description="此操作不可撤销。删除后该规范词及其别名映射将被永久移除。"
            submit="确认删除"
            destructive
            close={() => setDeleting(undefined)}
            save={async () => {
              await deleteKbGlossaryTerm({ ...options, path: { term_id: deleting.id } })
              await refresh()
            }}
          >
            <p>确认删除规范词「{deleting.canonical_name}」？</p>
          </FormDialog>
        )}
      </ReviewWrite>
    </>
  )
}

export function Conflicts() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const [status, setStatus] = useState<string>()
  const [page, setPage] = useState(1)
  const [deciding, setDeciding] = useState<KbConflictInfo>()
  const query = { resolution_status: status, page, page_size: pageSize }
  const conflicts = useQuery({
    queryKey: ["kb", "conflicts", query],
    queryFn: async ({ signal }) => (await listKbConflicts({ ...options, signal, query })).data,
  })
  function clearFilters() {
    setStatus(undefined)
    setPage(1)
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 py-1.5">
        <Filter
          label="裁决状态"
          items={resolutionStatuses}
          value={status}
          change={(value) => {
            setStatus(value)
            setPage(1)
          }}
        />
        {status && (
          <Action size="sm" variant="outline" onClick={clearFilters}>
            清除筛选
          </Action>
        )}
      </div>
      <ListGroupHeader>
        指标冲突 <span className={numeric}>{conflicts.data?.total}</span>
      </ListGroupHeader>
      <QueryStatus
        pending={conflicts.isPending}
        error={conflicts.error}
        empty={conflicts.data?.items.length === 0}
        onRetry={() => void conflicts.refetch()}
        filtered={Boolean(status)}
        onResetFilters={clearFilters}
      />
      {!!conflicts.data?.items.length && (
        <KbTable
          label="指标冲突"
          columns={[
            "指标键",
            "主语 / 谓词",
            "数值 A",
            "数值 B",
            "严重级别",
            "裁决状态",
            "裁决备注",
            "",
          ]}
        >
          {conflicts.data.items.map((conflict) => (
            <TableRow key={conflict.id}>
              <TableCell className={numeric}>{conflict.metric_key}</TableCell>
              <TableCell>
                {conflict.subject_name} · {conflict.predicate}
              </TableCell>
              <TableCell className={numeric}>{conflict.value_a}</TableCell>
              <TableCell className={numeric}>{conflict.value_b}</TableCell>
              <TableCell>
                <Chip
                  dot={
                    conflict.severity === "high"
                      ? "rose"
                      : conflict.severity === "medium"
                        ? "amber"
                        : "muted"
                  }
                >
                  {conflict.severity}
                </Chip>
              </TableCell>
              <TableCell>
                <Status value={conflict.resolution_status} />
              </TableCell>
              <TableCell className="min-w-32 whitespace-pre-wrap">
                {conflict.resolution_note || "—"}
              </TableCell>
              <TableCell>
                <ReviewWrite>
                  <Action onClick={() => setDeciding(conflict)}>裁决</Action>
                </ReviewWrite>
              </TableCell>
            </TableRow>
          ))}
        </KbTable>
      )}
      <PageControls page={page} total={conflicts.data?.total ?? 0} change={setPage} />
      {deciding && (
        <ReviewWrite>
          <FormDialog
            title="裁决冲突"
            submit="确认裁决"
            close={() => setDeciding(undefined)}
            save={async (fields) => {
              const body = zResolveKbConflict.parse({
                resolution_status: fields.get("resolution_status"),
                resolution_note: fieldText(fields, "resolution_note").trim(),
              })
              await resolveKbConflict({ ...options, path: { conflict_id: deciding.id }, body })
              await Promise.all([
                cache.invalidateQueries({ queryKey: ["kb", "conflicts"] }),
                cache.invalidateQueries({ queryKey: ["kb", "documents", "detail"] }),
              ])
            }}
          >
            <p className={numeric}>
              {deciding.metric_key} · {deciding.value_a} / {deciding.value_b}
            </p>
            <Field label="裁决结果">
              <Select
                name="resolution_status"
                defaultValue={deciding.resolution_status === "dismissed" ? "dismissed" : "resolved"}
              >
                <Choices items={zResolveKbConflict.shape.resolution_status.options} />
              </Select>
            </Field>
            <Field label="裁决备注">
              <Textarea name="resolution_note" defaultValue={deciding.resolution_note} />
            </Field>
          </FormDialog>
        </ReviewWrite>
      )}
    </>
  )
}
