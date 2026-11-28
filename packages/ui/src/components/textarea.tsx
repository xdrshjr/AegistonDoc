import type { ComponentProps } from "react"
import { cn } from "cn"

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "min-h-20 py-2 w-full rounded-[6px] border border-[var(--line-control)] bg-[var(--bg-subtle)] px-2.5 text-[13px] text-foreground outline-none transition-colors placeholder:text-[var(--fg-tertiary)] focus-visible:border-ring aria-invalid:border-destructive disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}
