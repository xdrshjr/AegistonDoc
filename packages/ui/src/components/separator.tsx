import { Separator as Primitive } from "@base-ui/react/separator"
import { cn } from "cn"
export function Separator({
  className,
  ...props
}: Omit<Primitive.Props, "className"> & { className?: string }) {
  return (
    <Primitive
      data-slot="separator"
      className={cn(
        "shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:self-stretch",
        className,
      )}
      {...props}
    />
  )
}
