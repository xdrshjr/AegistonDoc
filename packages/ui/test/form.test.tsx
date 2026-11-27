// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { zRegisterRequest } from "@workspace/api-client/collab/zod"
import type { z } from "zod"
import { FormField } from "../src/components/form"
import { Input } from "../src/components/input"

afterEach(cleanup)
it("validates the generated registration schema and submits its parsed output", async () => {
  const submit = vi.fn<(data: z.output<typeof zRegisterRequest>) => void>()
  function Registration() {
    const { control, handleSubmit } = useForm({
      resolver: zodResolver(zRegisterRequest),
      defaultValues: {
        username: "test",
        display_name: "Test",
        invite_code: "code",
        password: "abcdefghij",
      },
    })
    return (
      <form onSubmit={handleSubmit((data) => submit(data))}>
        <FormField
          control={control}
          name="password"
          label="密码"
          description="请输入密码"
          render={(field) => <Input {...field} type="password" />}
        />
        <button>注册</button>
      </form>
    )
  }
  render(<Registration />)
  const password = screen.getByLabelText("密码")
  fireEvent.click(screen.getByRole("button"))
  const error = await screen.findByRole("alert")
  expect(password.getAttribute("aria-invalid")).toBe("true")
  expect(password.getAttribute("aria-describedby")?.split(" ")).toContain(error.id)
  expect(submit).not.toHaveBeenCalled()
  fireEvent.change(password, { target: { value: "Example12345" } })
  fireEvent.click(screen.getByRole("button"))
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      username: "test",
      display_name: "Test",
      invite_code: "code",
      password: "Example12345",
      department: "",
    }),
  )
  expect(password.getAttribute("aria-invalid")).toBe("false")
})
