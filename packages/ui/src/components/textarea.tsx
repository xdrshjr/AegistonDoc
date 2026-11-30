import type { ComponentProps } from "react"
import { cn } from "cn"

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "min-h-20 w-full rounded-[6px] border border-[var(--line-control)] bg-[var(--bg-subtle)] px-3 py-2 text-[14px] leading-[21px] text-foreground outline-none transition-colors placeholder:text-[var(--fg-secondary)] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:border-destructive disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}
