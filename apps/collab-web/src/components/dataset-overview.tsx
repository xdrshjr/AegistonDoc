import { useState } from "react"
import {
  cleanDataset,
  type CleanRule,
  type CleanResult,
  type DatasetDetail,
  type DatasetInfo,
  type PreviewRow,
} from "@workspace/api-client/collab"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Action, Feedback, Field, Select, useAction } from "@workspace/ui/workbench/common"
import type { WorkspaceOptions } from "../lib/collab-api"

const operations: Record<CleanRule["op"], string> = {
  drop_nulls: "去空值",
  fill_nulls: "填充空值",
  deduplicate: "去重",
  trim_whitespace: "去首尾空白",
  filter_range: "数值范围过滤",
  rename_column: "重命名列",
  cast_numeric: "转为数值",
}
const number = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 7 })
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 })
const cell = "border-b border-[var(--line-subtle)] px-2 py-1.5"
const numericCell = cell + " text-right tabular-nums"
const displayNumber = (value: number | null | undefined) =>
  value == null ? "—" : number.format(value)

function PreviewTable({
  columns,
  rows,
}: {
  columns: DatasetDetail["columns_json"]
  rows: PreviewRow[]
}) {
  if (!rows.length) return <p className="text-muted-foreground">没有可预览的数据行。</p>
  return (
    <div className="max-h-80 overflow-auto rounded-md border border-[var(--line-panel)]">
      <table className="w-full text-left text-xs">
        <thead className="sticky top-0 bg-[var(--bg-subtle)]">
          <tr>
            {columns.map((column) => (
              <th key={column.name} scope="col" className={column.numeric ? numericCell : cell}>
                {column.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {columns.map((column) => {
                const value = row[column.name]
                return (
                  <td
                    key={column.name}
                    className={
                      (column.numeric ? numericCell : cell) + " max-w-64 min-w-20 break-words"
                    }
                  >
                    {value == null ? "—" : String(value)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function DatasetOverview({
  dataset,
  options,
  writable,
  onSaved,
}: {
  dataset: DatasetDetail
  options: WorkspaceOptions
  writable: boolean
  onSaved: (dataset: DatasetInfo) => Promise<void>
}) {
  const [rules, setRules] = useState<CleanRule[]>([])
  const [op, setOp] = useState<CleanRule["op"]>("drop_nulls")
  const [column, setColumn] = useState("")
  const [result, setResult] = useState<CleanResult>()
  const [saved, setSaved] = useState(false)
  const [saveAsNew, setSaveAsNew] = useState(false)
  const task = useAction()
  const single =
    op === "filter_range" || op === "rename_column" || op === "fill_nulls" || op === "cast_numeric"
  const available = rules
    .reduce(
      (columns, rule) =>
        columns.map((item) =>
          rule.op === "rename_column" && item.name === rule.column
            ? { ...item, name: rule.new_name ?? item.name }
            : rule.op === "cast_numeric" && item.name === rule.column
              ? { ...item, numeric: true }
              : item,
        ),
      dataset.columns_json,
    )
    .filter((item) => op !== "filter_range" || item.numeric)
    .filter((item) => op !== "trim_whitespace" || item.dtype === "String")

  function updateRules(next: CleanRule[]) {
    setRules(next)
    setResult(undefined)
    setSaved(false)
    task.reset()
  }

  function run(previewOnly: boolean) {
    if (!rules.length || (!previewOnly && !writable)) return
    setSaved(false)
    void task.run(async () => {
      const { data } = await cleanDataset({
        ...options,
        path: { dataset_id: dataset.id },
        body: {
          operations: rules,
          preview_only: previewOnly,
          save_as_new: !previewOnly && saveAsNew,
        },
      })
      setResult(data)
      if (data.dataset) {
        setRules([])
        setSaved(true)
        await onSaved(data.dataset)
      }
    })
  }

  return (
    <div className="space-y-6">
      <section aria-label="列统计" className="space-y-2">
        <h2 className="text-sm font-semibold">列统计</h2>
        <div className="overflow-auto rounded-md border border-[var(--line-panel)]">
          <table className="w-full whitespace-nowrap text-left text-xs">
            <thead className="bg-[var(--bg-subtle)]">
              <tr>
                {[
                  "列名",
                  "类型",
                  "缺失数",
                  "缺失率",
                  "唯一值数",
                  "均值",
                  "中位数",
                  "标准差",
                  "最小值",
                  "最大值",
                ].map((label, index) => (
                  <th key={label} scope="col" className={index < 2 ? cell : numericCell}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {dataset.columns_json.map((column) => {
                const stats = dataset.summary_json.numeric?.[column.name]
                return (
                  <tr key={column.name}>
                    <th scope="row" className={cell + " font-medium"}>
                      {column.name}
                    </th>
                    <td className={cell}>{column.dtype}</td>
                    {[
                      displayNumber(column.null_count),
                      percent.format(column.missing_rate),
                      displayNumber(column.unique_count),
                      ...[stats?.mean, stats?.median, stats?.std, stats?.min, stats?.max].map(
                        displayNumber,
                      ),
                    ].map((value, index) => (
                      <td key={index} className={numericCell}>
                        {value}
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label="数据预览" className="space-y-2">
        <h2 className="text-sm font-semibold">数据预览</h2>
        <PreviewTable columns={dataset.columns_json} rows={dataset.preview_rows} />
      </section>

      <section aria-label="数据清洗" className="space-y-3 border-t border-[var(--line-panel)] pt-4">
        <h2 className="text-sm font-semibold">数据清洗</h2>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (rules.length >= 20 || (single && !column)) return
            const form = event.currentTarget
            const data = new FormData(form)
            const value = String(data.get("value") ?? "")
            const min = String(data.get("min") ?? "")
            const max = String(data.get("max") ?? "")
            const rule: CleanRule = { op, column: column || null }
            if (op === "fill_nulls") rule.value = value
            if (op === "rename_column") rule.new_name = value.trim()
            if (op === "filter_range") {
              if (min === "" && max === "") return
              rule.min = min === "" ? null : Number(min)
              rule.max = max === "" ? null : Number(max)
            }
            updateRules([...rules, rule])
            form.reset()
            setColumn("")
          }}
        >
          <Field label="清洗操作">
            <Select
              value={op}
              onChange={(event) => {
                setOp(event.target.value as CleanRule["op"])
                setColumn("")
              }}
            >
              {Object.entries(operations).map(([value, label]) => (
                <option value={value} key={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="清洗列">
            <Select
              value={column}
              onChange={(event) => setColumn(event.target.value)}
              required={single}
            >
              <option value="">{single ? "选择列" : "全部列"}</option>
              {available.map(({ name }) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
          {(op === "fill_nulls" || op === "rename_column") && (
            <Field label={op === "fill_nulls" ? "填充值" : "新列名"}>
              <Input
                key={op}
                name="value"
                required={op === "rename_column"}
                maxLength={op === "rename_column" ? 255 : 512}
              />
            </Field>
          )}
          {op === "filter_range" && (
            <>
              <Field label="范围下限">
                <Input className="w-28" name="min" type="number" step="any" />
              </Field>
              <Field label="范围上限">
                <Input className="w-28" name="max" type="number" step="any" />
              </Field>
            </>
          )}
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={task.busy || rules.length >= 20}
          >
            添加规则
          </Button>
        </form>
        {rules.length > 0 && (
          <ol aria-label="清洗规则" className="space-y-1">
            {rules.map((rule, index) => (
              <li
                key={index}
                className="flex items-center justify-between gap-2 border-b border-[var(--line-subtle)] text-xs"
              >
                <span>
                  {index + 1}. {operations[rule.op]} · {rule.column ?? "全部列"}
                  {rule.op === "fill_nulls" && " → " + JSON.stringify(rule.value)}
                  {rule.new_name && " → " + rule.new_name}
                  {rule.op === "filter_range" &&
                    " · " + (rule.min ?? "−∞") + " ～ " + (rule.max ?? "∞")}
                </span>
                <Action
                  disabled={task.busy}
                  aria-label={"移除规则 " + (index + 1)}
                  onClick={() => updateRules(rules.filter((_, i) => i !== index))}
                >
                  移除
                </Action>
              </li>
            ))}
          </ol>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!rules.length || task.busy}
            onClick={() => run(true)}
          >
            预览清洗效果
          </Button>
          {writable && (
            <>
              <Button size="sm" disabled={!rules.length || task.busy} onClick={() => run(false)}>
                保存清洗结果
              </Button>
              <label className="flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox"
                  checked={saveAsNew}
                  disabled={task.busy}
                  onChange={(event) => setSaveAsNew(event.target.checked)}
                />
                另存为新数据集
              </label>
            </>
          )}
        </div>
        <Feedback error={task.error} />
        {saved && <p role="status">清洗结果已保存。</p>}
        {result && (
          <div className="space-y-2">
            <p role="status" className="text-xs tabular-nums">
              行数 {result.before.row_count} → {result.after.row_count} · 空值{" "}
              {result.before.null_count} → {result.after.null_count}
            </p>
            <PreviewTable columns={result.columns} rows={result.preview_rows} />
          </div>
        )}
      </section>
    </div>
  )
}
