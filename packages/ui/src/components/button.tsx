import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center border border-transparent font-medium whitespace-nowrap transition-colors select-none outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_2px_rgba(0,0,0,0.12)] hover:bg-[var(--accent-hover)]",
        surface:
          "border-[var(--line-control)] bg-[var(--bg-elevated)] text-foreground shadow-[var(--shadow-control)] hover:bg-[var(--bg-hover)]",
        outline:
          "border-[var(--line-control)] bg-[var(--bg-elevated)] text-foreground shadow-[var(--shadow-control)] hover:bg-[var(--bg-hover)]",
        secondary:
          "border-[var(--line-subtle)] bg-secondary text-secondary-foreground hover:bg-[var(--bg-hover)]",
        ghost: "text-muted-foreground hover:bg-[var(--bg-hover)] hover:text-foreground",
        destructive:
          "border-[rgba(229,72,77,0.24)] bg-[rgba(229,72,77,0.10)] text-[#e5484d] hover:bg-[rgba(229,72,77,0.16)]",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        xs: "h-6 gap-1 rounded-[5px] px-2 text-[11.5px]",
        sm: "h-7 gap-1.5 rounded-[6px] px-2.5 text-[12px]",
        default: "h-8 gap-1.5 rounded-[6px] px-3 text-[12.5px]",
        lg: "h-[34px] gap-2 rounded-[7px] px-3.5 text-[13px]",
        icon: "size-[26px] rounded-[6px]",
        "icon-xs": "size-6 rounded-[5px]",
        "icon-sm": "size-7 rounded-[6px]",
        "icon-lg": "size-8 rounded-[6px]",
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
