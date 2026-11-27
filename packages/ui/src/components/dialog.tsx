import { Dialog as Primitive } from "@base-ui/react/dialog"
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
      <Primitive.Backdrop className="fixed inset-0 z-50 bg-black/50" />
      <Primitive.Popup
        data-slot="dialog-content"
        className={cn(
          "fixed left-1/2 top-1/2 z-50 grid max-h-[90dvh] w-[min(28rem,90vw)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-auto rounded-xl border bg-background p-6 shadow-lg",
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
      className={cn("text-lg font-semibold", className)}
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
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}
