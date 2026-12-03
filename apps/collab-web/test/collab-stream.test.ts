// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createAuthStore, setupApiClient } from "@workspace/api-client/auth"
import type { CollabAgentState, StreamMessage } from "@workspace/api-client/collab"
import { createClient } from "../../../packages/api-client/src/collab/client"
import { session } from "../../../packages/ui/test/workbench-harness"
import { createCollabTransport } from "../src/lib/collab-stream"

const user = session("researcher")
const key = "collab-stream:user-id:workspace:thread:writer"

function server(
  expiresIn: number,
  lastStreamId: string | null,
  readState = (): CollabAgentState => ({
    messages: [{ type: "ai", id: "checkpoint", content: "恢复" }],
  }),
) {
  const calls: string[] = []
  const client = createClient({
    adapter: async (config) => {
      calls.push(config.url!)
      const data = config.url?.endsWith("/refresh")
        ? { ...user, access_token: "new-token" }
        : config.url?.endsWith("/state")
          ? readState()
          : { last_stream_id: lastStreamId }
      return { data, status: 200, statusText: "OK", config, headers: {} }
    },
  })
  const store = createAuthStore()
  store.getState().setSession({ ...user, expires_in: expiresIn })
  store.getState().setCurrentWorkspaceId("workspace")
  const auth = setupApiClient(client, store)
  return { calls, transport: createCollabTransport(auth, "workspace", "thread", false) }
}

function sse(...events: [string, string, unknown][]) {
  return new Response(
    events
      .map(([id, event, data]) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      .join(""),
  )
}

async function collect<T>(events: AsyncIterable<T>) {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}

beforeEach(() => sessionStorage.clear())
afterEach(() => vi.unstubAllGlobals())

it.each([false, true])(
  "refreshes a token below two minutes before POST (resume: %s)",
  async (resume) => {
    const { calls, transport } = server(119, null)
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      expect(calls).toEqual(["/api/v1/auth/refresh"])
      expect(init.method).toBe("POST")
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer new-token")
      expect(new Headers(init.headers).get("X-Workspace-ID")).toBe("workspace")
      expect(JSON.parse(String(init.body))).toMatchObject(
        resume
          ? { command: { resume: { approved: false } } }
          : { input: { messages: [{ type: "human", content: "开始" }] } },
      )
      return sse(["1-0", "end", null])
    })
    vi.stubGlobal("fetch", request)
    const events = await transport.stream({
      input: resume ? null : { messages: [{ type: "human", content: "开始" }] },
      command: resume ? { resume: { approved: false } } : undefined,
      signal: new AbortController().signal,
      context: undefined,
      config: undefined,
    })
    expect(await collect(events)).toEqual([{ id: "1-0", event: "end", data: null }])
    expect(request).toHaveBeenCalledTimes(1)
  },
)

it("restores the checkpoint before joining unconsumed events with Last-Event-ID", async () => {
  sessionStorage.setItem(key, "33-9:open")
  const { calls, transport } = server(119, "33-10")
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(calls).toEqual([
        "/api/v1/threads/thread/state",
        "/api/v1/threads/thread",
        "/api/v1/auth/refresh",
      ])
      expect(url).toBe("/api/v1/threads/thread/stream")
      expect(init.method).toBe("GET")
      const headers = new Headers(init.headers)
      expect(headers.get("Last-Event-ID")).toBe("33-9")
      expect(headers.get("Authorization")).toBe("Bearer new-token")
      return sse(["33-10", "values", { outline_confirmed: true }], ["33-11", "end", null])
    }),
  )
  const events = await transport.stream({
    input: undefined,
    command: undefined,
    context: undefined,
    config: undefined,
    signal: new AbortController().signal,
  })
  const result = await collect(events)
  expect(result.map(({ id }) => id)).toEqual([undefined, "33-10", "33-11"])
  expect(result[0].data).toMatchObject({ messages: [{ content: "恢复" }] })
  expect(sessionStorage.getItem(key)).toBe("33-11:end")
})

it("reconnects after a severed response and never restarts the POST", async () => {
  const { calls, transport } = server(600, "10-2")
  const request = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      return sse(
        ["10-0", "metadata", { run_id: "run" }],
        ["10-1", "values", { outline_markdown: "已接收" }],
      )
    }
    expect(calls).toEqual(["/api/v1/threads/thread"])
    const headers = new Headers(init.headers)
    expect(headers.get("Last-Event-ID")).toBe("10-1")
    expect(headers.get("Authorization")).toBe("Bearer access")
    return sse(["10-2", "values", { outline_markdown: "补流" }], ["10-3", "end", null])
  })
  vi.stubGlobal("fetch", request)
  const events = await transport.stream({
    input: { messages: [{ type: "human", content: "开始" }] },
    command: undefined,
    context: undefined,
    config: undefined,
    signal: new AbortController().signal,
  })
  expect((await collect(events)).map(({ id }) => id)).toEqual(["10-0", "10-1", "10-2", "10-3"])
  expect(request.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET"])
  expect(sessionStorage.getItem(key)).toBe("10-3:end")
})

it("retains the submitted turn through partial and incomplete snapshots, then restores the durable transcript", async () => {
  const earlier: StreamMessage = { type: "human", id: "earlier", content: "先看导言" }
  const human: StreamMessage = { type: "human", id: "user", content: "帮我把标题给成英文" }
  const ai: StreamMessage = { type: "ai", id: "reply", content: "已生成标题修订。" }
  let state: CollabAgentState = { messages: [earlier] }
  const { transport } = server(600, null, () => state)
  const submission = { signal: new AbortController().signal, context: undefined, config: undefined }
  const restore = { ...submission, input: undefined, command: undefined }
  await collect(await transport.stream(restore))

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      sse(
        ["20-1", "values", { active_doc_id: "document" }],
        ["20-2", "messages/partial", [{ ...ai, id: "raw", content: "处理中" }]],
        ["20-3", "messages/complete", [ai]],
        ["20-4", "values", { messages: [ai] }],
        ["20-5", "values", { messages: [earlier, human, ai] }],
        ["20-6", "end", null],
      ),
    ),
  )
  const events = await collect(await transport.stream({ ...restore, input: { messages: [human] } }))
  expect(events.filter(({ event }) => event === "values").map(({ data }) => data)).toMatchObject([
    { messages: [earlier, human] },
    { messages: [earlier, human, ai] },
    { messages: [earlier, human, ai] },
  ])
  expect(events[1]).toMatchObject({ event: "custom", data: { collabMessages: [{ id: "raw" }] } })

  // A checkpoint read before persistence catches up cannot erase the in-memory turn.
  expect(await collect(await transport.stream(restore))).toMatchObject([
    { event: "values", data: { messages: [earlier, human, ai] } },
  ])
  state = { messages: [earlier, human, ai] }
  const reopened = server(600, "20-6", () => state).transport
  expect(await collect(await reopened.stream(restore))).toMatchObject([
    { event: "values", data: { messages: [earlier, human, ai] } },
  ])
})
