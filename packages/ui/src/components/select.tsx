import { Select as Primitive } from "@base-ui/react/select"
import { cn } from "cn"
export const Select = Primitive.Root
export const SelectValue = Primitive.Value
export function SelectTrigger({
  className,
  children,
  ...props
}: Omit<Primitive.Trigger.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Trigger
      data-slot="select-trigger"
      className={cn(
        "flex min-h-9 items-center justify-between gap-2 rounded-md border border-input px-3 text-sm focus-visible:ring-2 aria-invalid:border-destructive",
        className,
      )}
      {...props}
    >
      {children}
      <Primitive.Icon />
    </Primitive.Trigger>
  )
}
export function SelectContent({
  className,
  children,
  ...props
}: Omit<Primitive.Popup.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Portal>
      <Primitive.Positioner sideOffset={4} className="z-50">
        <Primitive.Popup
          data-slot="select-content"
          className={cn(
            "max-h-[var(--available-height)] min-w-[var(--anchor-width)] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md",
            className,
          )}
          {...props}
        >
          <Primitive.List>{children}</Primitive.List>
        </Primitive.Popup>
      </Primitive.Positioner>
    </Primitive.Portal>
  )
}
export function SelectItem({
  className,
  children,
  ...props
}: Omit<Primitive.Item.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Item
      data-slot="select-item"
      className={cn(
        "flex items-center justify-between gap-2 rounded px-2 py-1.5 text-sm data-highlighted:bg-accent data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.ItemText>{children}</Primitive.ItemText>
      <Primitive.ItemIndicator>✓</Primitive.ItemIndicator>
    </Primitive.Item>
  )
}
