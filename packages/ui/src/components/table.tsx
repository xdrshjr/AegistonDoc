import type { ComponentProps } from "react"
import { cn } from "cn"

export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <table
      data-slot="table"
      className={cn("w-full caption-bottom text-[14px] leading-[21px] tabular-nums", className)}
      {...props}
    />
  )
}

export function TableHeader({ className, ...props }: ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn(
        "border-b border-border bg-[var(--bg-subtle)] text-[12px] leading-[18px] font-medium text-[var(--fg-secondary)]",
        className,
      )}
      {...props}
    />
  )
}

export function TableBody({ className, ...props }: ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("divide-y divide-[var(--line-subtle)]", className)}
      {...props}
    />
  )
}

export function TableRow({ className, ...props }: ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn("transition-colors hover:bg-[var(--bg-hover)]", className)}
      {...props}
    />
  )
}

export function TableHead({ className, ...props }: ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn("h-8 px-4 text-start font-medium", className)}
      {...props}
    />
  )
}

export function TableCell({ className, ...props }: ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn("h-[38px] px-4 py-2 text-[14px] leading-[21px]", className)}
      {...props}
    />
  )
}

export function TableCaption({ className, ...props }: ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-3 text-[12px] leading-[18px] text-muted-foreground", className)}
      {...props}
    />
  )
}

export function ListGroupHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="list-group-header"
      className={cn(
        "flex min-h-7 items-center gap-2 border-b border-[var(--line-subtle)] bg-[var(--bg-subtle)] px-4 py-1 text-[12px] leading-[18px] font-medium text-[var(--fg-secondary)]",
        className,
      )}
      {...props}
    />
  )
}

export function ListRow({
  className,
  twoLine = false,
  ...props
}: ComponentProps<"div"> & { twoLine?: boolean }) {
  return (
    <div
      data-slot="list-row"
      className={cn(
        "group flex items-center justify-between gap-4 border-b border-[var(--line-subtle)] px-4 py-2 text-[14px] leading-[21px] transition-colors hover:bg-[var(--bg-hover)]",
        twoLine ? "min-h-[48px]" : "min-h-[38px]",
        className,
      )}
      {...props}
    />
  )
}

export function MetricStrip({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="metric-strip"
      className={cn("grid auto-cols-fr grid-flow-col border-b border-border", className)}
      {...props}
    />
  )
}

export function MetricCell({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="metric-cell"
      className={cn(
        "min-w-0 border-r border-[var(--line-subtle)] px-4 py-3 last:border-r-0",
        className,
      )}
      {...props}
    />
  )
}
