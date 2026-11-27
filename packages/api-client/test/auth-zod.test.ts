import { describe, expect, it } from "vitest"
import { zRegisterRequest, zCreateUserCollabRole } from "@workspace/api-client/collab/zod"
import { zChangePasswordRequest, zCreateUserKbRole } from "@workspace/api-client/kb/zod"

describe("generated auth contracts", () => {
  it.each([9, 10, 64, 65])("checks password length %i on both services", (length) => {
    const password = "Aa1!" + "x".repeat(length - 4)
    const valid = length >= 10 && length <= 64
    expect(
      zRegisterRequest.safeParse({
        username: "person",
        display_name: "Person",
        invite_code: "test",
        password,
      }).success,
    ).toBe(valid)
    expect(
      zChangePasswordRequest.safeParse({ old_password: "old", new_password: password }).success,
    ).toBe(valid)
  })
  it("keeps service roles distinct", () => {
    const user = { username: "person", display_name: "Person", sys_role: "kb_admin" }
    expect(zCreateUserKbRole.safeParse(user).success).toBe(true)
    expect(zCreateUserCollabRole.safeParse(user).success).toBe(false)
  })
})
