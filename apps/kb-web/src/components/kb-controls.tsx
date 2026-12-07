import type { ReactNode } from "react"
import { PermissionGate } from "@workspace/ui/auth"
import { StatusRing } from "@workspace/ui/components/icons"
import {
  MetricCell,
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@workspace/ui/components/table"
import { Action, Chip, Feedback, Modal, Select, useAction } from "@workspace/ui/workbench/common"
import { kbEditors, kbStatus, numeric } from "../lib/kb-api"

export function ReviewWrite({ children }: { children: ReactNode }) {
  return <PermissionGate allowSysRoles={kbEditors}>{children}</PermissionGate>
}

export function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <MetricCell>
      <p className="mb-2 text-[12px] leading-[18px] text-muted-foreground">{label}</p>
      <div
        className={
          typeof children === "number"
            ? `${numeric} text-[14px] leading-[21px] font-medium`
            : "text-[14px] leading-[21px] font-medium"
        }
      >
        {children}
      </div>
    </MetricCell>
  )
}

export function Status({ value, label }: { value: string; label?: string }) {
  const { ring, dot } = kbStatus(value)
  return (
    <span className="inline-flex items-center gap-1.5" aria-label={label}>
      <StatusRing state={ring} />
      <Chip dot={dot}>{value}</Chip>
    </span>
  )
}

export function Filter<T extends string>({
  label,
  items,
  value,
  change,
}: {
  label: string
  items: readonly T[]
  value: T | undefined
  change: (value: T | undefined) => void
}) {
  return (
    <Select
      aria-label={label}
      className="h-8"
      value={value ?? ""}
      onChange={(event) => change(items.find((item) => item === event.target.value))}
    >
      <option value="">{label} · 全部</option>
      {items.map((item) => (
        <option key={item}>{item}</option>
      ))}
    </Select>
  )
}

export type KbColumn = string | { label: string; numeric?: boolean }

export function KbTable({
  label,
  columns,
  children,
}: {
  label: string
  columns: readonly KbColumn[]
  children: ReactNode
}) {
  return (
    <div className="overflow-x-auto">
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {columns.map((column, index) => {
              const title = typeof column === "string" ? column : column.label
              const isNumeric = typeof column !== "string" && column.numeric === true
              return (
                <TableHead
                  key={index}
                  scope="col"
                  className={isNumeric ? "text-right tabular-nums" : undefined}
                >
                  {title}
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  )
}

export function FormDialog({
  title,
  description,
  close,
  save,
  submit = "保存",
  destructive = false,
  children,
}: {
  title: string
  description?: ReactNode
  close: () => void
  save: (fields: FormData) => Promise<void>
  submit?: string
  destructive?: boolean
  children: ReactNode
}) {
  const action = useAction()
  return (
    <Modal
      title={title}
      description={description}
      close={() => {
        if (!action.busy) close()
      }}
    >
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void action.run(async () => {
            await save(fields)
            close()
          })
        }}
      >
        <fieldset disabled={action.busy} className="grid min-w-0 gap-3">
          {children}
        </fieldset>
        <Feedback error={action.error} />
        <div className="flex justify-end gap-2">
          <Action size="sm" disabled={action.busy} onClick={close}>
            取消
          </Action>
          <Action
            type="submit"
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={action.busy}
          >
            {submit}
          </Action>
        </div>
      </form>
    </Modal>
  )
}
