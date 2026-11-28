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
        "inline-flex h-[18px] w-[32px] items-center rounded-full bg-input px-0.5 data-checked:bg-primary focus-visible:ring-2 disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.Thumb className="size-[14px] rounded-full bg-white shadow-[var(--shadow-control)] transition-transform data-checked:translate-x-[14px]" />
    </Primitive.Root>
  )
}
