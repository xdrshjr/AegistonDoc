import { Tabs as Primitive } from "@base-ui/react/tabs"
import { cn } from "cn"

export const Tabs = Primitive.Root

type TabsVariant = "default" | "topbar"

export function TabsList({
  className,
  variant = "default",
  ...props
}: Omit<Primitive.List.Props, "className"> & { className?: string; variant?: TabsVariant }) {
  return (
    <Primitive.List
      data-slot="tabs-list"
      className={cn(
        variant === "topbar"
          ? "inline-flex h-full items-stretch"
          : "inline-flex flex-wrap items-center gap-0.5 rounded-[8px] border border-[var(--line-subtle)] bg-[var(--bg-hover)] p-0.5",
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({
  className,
  variant = "default",
  ...props
}: Omit<Primitive.Tab.Props, "className"> & { className?: string; variant?: TabsVariant }) {
  return (
    <Primitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex items-center justify-center gap-1.5 text-[13px] leading-[20px] font-medium text-muted-foreground outline-none transition-colors data-active:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
        variant === "topbar"
          ? "relative shrink-0 px-2.5 whitespace-nowrap hover:text-foreground focus-visible:ring-inset data-active:after:absolute data-active:after:inset-x-1 data-active:after:bottom-0 data-active:after:h-0.5 data-active:after:rounded-t-sm data-active:after:bg-primary"
          : "h-7 rounded-[6px] px-2.5 data-active:bg-[var(--bg-elevated)] data-active:shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0_0_1px_var(--line-subtle)]",
        className,
      )}
      {...props}
    />
  )
}

export function TabsContent({
  className,
  ...props
}: Omit<Primitive.Panel.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Panel
      data-slot="tabs-content"
      className={cn("mt-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/40", className)}
      {...props}
    />
  )
}
