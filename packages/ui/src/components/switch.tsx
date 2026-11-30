import { Switch as Primitive } from "@base-ui/react/switch"
import { cn } from "cn"

export function Switch({
  className,
  ...props
}: Omit<Primitive.Root.Props, "className" | "children"> & { className?: string }) {
  return (
    <Primitive.Root
      data-slot="switch"
      className={cn(
        "inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full bg-input px-0.5 outline-none transition-colors data-checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.Thumb className="size-[14px] rounded-full bg-white shadow-[var(--shadow-control)] transition-transform data-checked:translate-x-[14px]" />
    </Primitive.Root>
  )
}
