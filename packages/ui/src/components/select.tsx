import { Select as Primitive } from "@base-ui/react/select"
import { Icons } from "./icons"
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
        "flex h-8 items-center justify-between gap-2 rounded-[6px] border border-input bg-[var(--bg-subtle)] px-2.5 text-[13px] outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 aria-invalid:border-destructive",
        className,
      )}
      {...props}
    >
      {children}
      <Primitive.Icon>
        <Icons.ChevronDown />
      </Primitive.Icon>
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
            "max-h-[var(--available-height)] min-w-[var(--anchor-width)] overflow-auto rounded-[8px] border border-border bg-popover p-1 text-popover-foreground shadow-[var(--shadow-modal)]",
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
        "flex min-h-7 items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-[12.5px] data-highlighted:bg-accent data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.ItemText>{children}</Primitive.ItemText>
      <Primitive.ItemIndicator>
        <Icons.Check />
      </Primitive.ItemIndicator>
    </Primitive.Item>
  )
}
