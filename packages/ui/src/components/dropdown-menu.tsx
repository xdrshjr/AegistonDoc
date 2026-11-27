import { Menu as Primitive } from "@base-ui/react/menu"
import { cn } from "cn"
export const DropdownMenu = Primitive.Root
export const DropdownMenuTrigger = Primitive.Trigger
export function DropdownMenuContent({
  className,
  ...props
}: Omit<Primitive.Popup.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Portal>
      <Primitive.Positioner sideOffset={4} className="z-50">
        <Primitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(
            "min-w-36 rounded-md border bg-popover p-1 text-popover-foreground shadow-md",
            className,
          )}
          {...props}
        />
      </Primitive.Positioner>
    </Primitive.Portal>
  )
}
export function DropdownMenuItem({
  className,
  ...props
}: Omit<Primitive.Item.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Item
      data-slot="dropdown-menu-item"
      className={cn(
        "rounded px-2 py-1.5 text-sm data-highlighted:bg-accent data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}
