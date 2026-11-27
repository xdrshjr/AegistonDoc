import type { ComponentProps } from "react"
import { cn } from "cn"

export function Alert({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      role="alert"
      data-slot="alert"
      className={cn("grid gap-1 rounded-lg border p-4 text-sm", className)}
      {...props}
    />
  )
}

export function AlertTitle({ className, ...props }: ComponentProps<"h3">) {
  return <h3 data-slot="alert-title" className={cn("font-semibold", className)} {...props} />
}

export function AlertDescription({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  )
}
