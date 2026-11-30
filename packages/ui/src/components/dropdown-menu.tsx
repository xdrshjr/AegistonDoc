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
            "min-w-40 rounded-[8px] border border-[var(--line-panel)] bg-popover p-1 text-popover-foreground shadow-[var(--shadow-modal)] outline-none",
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
        "flex min-h-8 cursor-default items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-[13px] leading-[20px] outline-none transition-colors data-highlighted:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}
