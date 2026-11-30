import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center border border-transparent font-medium whitespace-nowrap transition-colors select-none outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-[var(--accent-hover)]",
        surface:
          "border-[var(--line-control)] bg-[var(--bg-elevated)] text-foreground shadow-[var(--shadow-control)] hover:bg-[var(--bg-hover)]",
        outline:
          "border-[var(--line-control)] bg-[var(--bg-elevated)] text-foreground shadow-[var(--shadow-control)] hover:bg-[var(--bg-hover)]",
        secondary:
          "border-[var(--line-subtle)] bg-secondary text-secondary-foreground hover:bg-[var(--bg-hover)]",
        ghost: "text-muted-foreground hover:bg-[var(--bg-hover)] hover:text-foreground",
        destructive:
          "border-status-danger/35 bg-status-danger-bg text-status-danger hover:bg-status-danger/15",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        xs: "h-7 gap-1.5 rounded-[6px] px-2 text-[12px] leading-[18px]",
        sm: "h-8 gap-1.5 rounded-[6px] px-2.5 text-[13px] leading-[20px]",
        default: "h-9 gap-1.5 rounded-[6px] px-3 text-[13px] leading-[20px]",
        lg: "h-10 gap-2 rounded-[8px] px-4 text-[14px] leading-[21px]",
        icon: "size-8 rounded-[6px] pointer-coarse:size-10",
        "icon-xs": "size-7 rounded-[6px] pointer-coarse:size-9",
        "icon-sm": "size-7 rounded-[6px] pointer-coarse:size-9",
        "icon-lg": "size-9 rounded-[8px] pointer-coarse:size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
