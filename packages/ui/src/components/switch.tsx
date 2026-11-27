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
        "inline-flex h-5 w-9 items-center rounded-full bg-input px-0.5 data-checked:bg-primary focus-visible:ring-2 disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.Thumb className="size-4 rounded-full bg-background transition-transform data-checked:translate-x-4" />
    </Primitive.Root>
  )
}
