import type { ComponentProps } from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const variants = cva(
  "inline-flex h-5 items-center gap-1.5 rounded-[5px] border px-1.5 text-[11px] font-medium whitespace-nowrap tabular-nums",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground",
        secondary: "border-[var(--line-subtle)] bg-secondary text-secondary-foreground",
        outline: "bg-transparent border-[var(--line-panel)] text-muted-foreground",
        ghost: "bg-transparent border-[var(--line-panel)] text-muted-foreground",
        accent: "bg-[var(--accent-soft)] border-[var(--accent-line)] text-primary",
        success: "border-status-success/35 bg-status-success-bg text-status-success",
        warning: "border-status-warning/35 bg-status-warning-bg text-status-warning",
        destructive: "border-status-danger/35 bg-status-danger-bg text-status-danger",
        ins: "border-revision-ins-border bg-revision-ins-bg text-revision-ins",
        del: "border-revision-del-border bg-revision-del-bg text-revision-del",
      },
    },
    defaultVariants: { variant: "default" },
  },
)

const dotColors = {
  emerald: "#27a644",
  amber: "#f59e0b",
  rose: "#e5484d",
  accent: "var(--accent-brand)",
  muted: "var(--fg-tertiary)",
}

export function Badge({
  className,
  variant,
  dot,
  mono,
  children,
  ...props
}: ComponentProps<"span"> &
  VariantProps<typeof variants> & { dot?: keyof typeof dotColors; mono?: boolean }) {
  return (
    <span
      data-slot="badge"
      className={cn(variants({ variant }), mono && "font-mono", className)}
      {...props}
    >
      {dot && (
        <span
          aria-hidden="true"
          data-slot="badge-dot"
          className="size-[5px] shrink-0 rounded-full"
          style={{ background: dotColors[dot] }}
        />
      )}
      {children}
    </span>
  )
}

export function AvatarCircle({ text, hue = 250 }: { text: string; hue?: number }) {
  return (
    <span
      style={{
        background: `hsla(${hue}, 55%, 52%, 0.16)`,
        color: `hsl(${hue}, 65%, 58%)`,
        border: `1px solid hsla(${hue}, 55%, 52%, 0.25)`,
      }}
      className="inline-flex size-[20px] shrink-0 items-center justify-center rounded-full text-[10px] font-semibold tracking-tight select-none"
    >
      {text}
    </span>
  )
}

export function Keycap({ children }: { children: React.ReactNode }) {
  return (
    <kbd
      style={{
        background: "var(--bg-subtle)",
        border: "1px solid var(--line-panel)",
        color: "var(--fg-tertiary)",
      }}
      className="inline-flex h-[18px] items-center rounded-[4px] px-1 font-mono text-[10px] leading-none"
    >
      {children}
    </kbd>
  )
}
