import { expect, it } from "vitest"
import { zCollabSlotType } from "@workspace/api-client/collab/zod"
import { zKbSlotType } from "@workspace/api-client/kb/zod"

it.each(["chat", "vl", "embedding", "rerank", "unknown"])(
  "validates the %s slot on each service",
  (slot) => {
    expect(zCollabSlotType.safeParse(slot).success).toBe(slot === "chat" || slot === "vl")
    expect(zKbSlotType.safeParse(slot).success).toBe(slot !== "unknown")
  },
)
