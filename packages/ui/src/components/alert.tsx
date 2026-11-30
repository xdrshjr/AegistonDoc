import type { ComponentProps } from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const variants = cva("grid gap-1 rounded-[8px] border px-3 py-2 text-[13px] leading-[20px]", {
  variants: {
    variant: {
      default: "bg-card text-card-foreground",
      info: "border-status-info/35 bg-status-info-bg text-status-info",
      success: "border-status-success/35 bg-status-success-bg text-status-success",
      warning: "border-status-warning/35 bg-status-warning-bg text-status-warning",
      destructive: "border-status-danger/35 bg-status-danger-bg text-status-danger",
    },
  },
  defaultVariants: { variant: "default" },
})

export function Alert({
  className,
  variant,
  ...props
}: ComponentProps<"div"> & VariantProps<typeof variants>) {
  return (
    <div
      role="alert"
      data-slot="alert"
      className={cn(variants({ variant }), className)}
      {...props}
    />
  )
}

export function AlertTitle({ className, ...props }: ComponentProps<"h3">) {
  return <h3 data-slot="alert-title" className={cn("font-medium", className)} {...props} />
}

export function AlertDescription({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-description" className={cn("leading-5", className)} {...props} />
}
