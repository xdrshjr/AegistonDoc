import { Dialog as Primitive } from "@base-ui/react/dialog"
import type { ComponentProps } from "react"
import { cn } from "cn"

export const Dialog = Primitive.Root
export const DialogTrigger = Primitive.Trigger
export const DialogClose = Primitive.Close

export function DialogContent({
  className,
  ...props
}: Omit<Primitive.Popup.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Portal>
      <Primitive.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[3px]" />
      <Primitive.Popup
        data-slot="dialog-content"
        className={cn(
          "fixed left-1/2 top-1/2 z-50 grid max-h-[90dvh] w-[min(28rem,92vw)] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-[10px] border border-[var(--line-panel)] bg-popover p-0 text-popover-foreground shadow-[var(--shadow-modal)] [&:not(:has(>[data-slot^=dialog-header],>[data-slot^=dialog-body],>[data-slot^=dialog-footer]))]:gap-3 [&:not(:has(>[data-slot^=dialog-header],>[data-slot^=dialog-body],>[data-slot^=dialog-footer]))]:p-4",
          className,
        )}
        {...props}
      />
    </Primitive.Portal>
  )
}

export function DialogTitle({
  className,
  ...props
}: Omit<Primitive.Title.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Title
      data-slot="dialog-title"
      className={cn("text-[14px] leading-[21px] font-semibold", className)}
      {...props}
    />
  )
}

export function DialogDescription({
  className,
  ...props
}: Omit<Primitive.Description.Props, "className"> & { className?: string }) {
  return (
    <Primitive.Description
      data-slot="dialog-description"
      className={cn("text-[12px] leading-[18px] text-muted-foreground", className)}
      {...props}
    />
  )
}

export function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("border-b border-[var(--line-subtle)] px-4 py-3", className)}
      {...props}
    />
  )
}

export function DialogBody({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="dialog-body" className={cn("px-4 py-4", className)} {...props} />
}

export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex items-center justify-end gap-2 border-t border-[var(--line-subtle)] bg-[var(--bg-subtle)] px-4 py-3",
        className,
      )}
      {...props}
    />
  )
}
