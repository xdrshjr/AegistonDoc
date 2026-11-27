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
      className={cn("inline-flex gap-1 rounded-md bg-muted p-1", className)}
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
        "rounded px-3 py-1 text-sm data-active:bg-background data-active:shadow-sm focus-visible:ring-2",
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
      className={cn("mt-3 outline-none focus-visible:ring-2", className)}
      {...props}
    />
  )
}
