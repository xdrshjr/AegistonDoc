import type { ComponentProps } from "react"
import { cn } from "cn"

export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <table
      data-slot="table"
      className={cn("w-full caption-bottom text-sm tabular-nums", className)}
      {...props}
    />
  )
}

export function TableHeader({ className, ...props }: ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn(
        "border-b border-border bg-[var(--bg-subtle)] text-[11.5px] text-[var(--fg-tertiary)]",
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
      className={cn("h-[30px] px-4 text-start font-medium", className)}
      {...props}
    />
  )
}

export function TableCell({ className, ...props }: ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn("h-[38px] px-4 py-1.5 text-[12.5px]", className)}
      {...props}
    />
  )
}

export function TableCaption({ className, ...props }: ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-3 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export function ListGroupHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="list-group-header"
      className={cn(
        "flex h-7 items-center gap-2 border-b border-[var(--line-subtle)] bg-[var(--bg-subtle)] px-5 text-[11.5px] font-medium",
        className,
      )}
      {...props}
    />
  )
}

export function ListRow({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="list-row"
      className={cn(
        "group flex min-h-[38px] items-center justify-between gap-4 border-b border-[var(--line-subtle)] px-5 py-1.5 text-[12.5px] transition-colors hover:bg-[var(--bg-hover)]",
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
        "min-w-0 border-r border-[var(--line-subtle)] px-6 py-4 last:border-r-0",
        className,
      )}
      {...props}
    />
  )
}
