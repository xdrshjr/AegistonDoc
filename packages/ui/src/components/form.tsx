import { useId, type ReactNode } from "react"
import {
  useController,
  type UseControllerProps,
  type FieldValues,
  type FieldPath,
  type ControllerRenderProps,
} from "react-hook-form"
import { Label } from "./label"

export { FormProvider as Form } from "react-hook-form"

type FieldControl<T extends FieldValues, N extends FieldPath<T>> = ControllerRenderProps<T, N> & {
  id: string
  "aria-invalid": boolean
  "aria-describedby"?: string
}

export function FormField<T extends FieldValues, N extends FieldPath<T>, Output = T>({
  label,
  description,
  render,
  ...options
}: UseControllerProps<T, N, Output> & {
  label: ReactNode
  description?: ReactNode
  render: (control: FieldControl<T, N>) => ReactNode
}) {
  const id = useId()
  const {
    field,
    fieldState: { invalid, error },
  } = useController(options)
  const describedBy = [description && id + "-description", error?.message && id + "-error"]
    .filter(Boolean)
    .join(" ")
  return (
    <div data-slot="form-field" className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {render({
        ...field,
        id,
        "aria-invalid": invalid,
        "aria-describedby": describedBy || undefined,
      })}
      {description && (
        <p id={id + "-description"} className="text-[12px] leading-[18px] text-muted-foreground">
          {description}
        </p>
      )}
      {error?.message && (
        <p id={id + "-error"} role="alert" className="text-[12px] leading-[18px] text-destructive">
          {error.message}
        </p>
      )}
    </div>
  )
}
