import { Tabs as Primitive } from "@base-ui/react/tabs"
import { cn } from "cn"

export const Tabs = Primitive.Root

export function TabsList({
  className,
  ...props
}: Omit<Primitive.List.Props, "className"> & { className?: string }) {
  return (
    <Primitive.List
      data-slot="tabs-list"
      className={cn(
        "inline-flex flex-wrap items-center gap-0.5 rounded-[8px] border border-[var(--line-subtle)] bg-[var(--bg-hover)] p-0.5",
        className,
      )}
      {...props}
    />
  )
}

export function TabsTrigger({
  className,
  ...props
}: Omit<Primitive.Tab.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex h-7 items-center justify-center gap-1.5 rounded-[6px] px-2.5 text-[13px] leading-[20px] font-medium text-muted-foreground outline-none transition-colors data-active:bg-[var(--bg-elevated)] data-active:text-foreground data-active:shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0_0_1px_var(--line-subtle)] focus-visible:ring-2 focus-visible:ring-ring/40",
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
