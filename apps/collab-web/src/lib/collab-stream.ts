import { FetchStreamTransport, type UseStreamTransport } from "@langchain/langgraph-sdk/react"
import {
  getThread,
  getThreadState,
  type CollabAgentState,
  type StreamMessage,
} from "@workspace/api-client/collab"
import type { AuthClient } from "@workspace/api-client/auth"
import { readSession, workspaceOptions, writeSession } from "./collab-api"

type Transport = UseStreamTransport<CollabAgentState>
type Submission = Parameters<Transport["stream"]>[0]
type Frame = Awaited<ReturnType<Transport["stream"]>> extends AsyncGenerator<infer T> ? T : never
const streamId = /^(0|[1-9]\d{0,19})-(0|[1-9]\d{0,19})$/

class StreamRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function before(a: string, b: string) {
  const [timeA, seqA] = a.split("-").map(BigInt)
  const [timeB, seqB] = b.split("-").map(BigInt)
  return timeA < timeB || (timeA === timeB && seqA < seqB)
}

// The SDK treats values with __interrupt__ as interrupt-only. Keep the full
// checkpoint and send the interrupt separately via the API's interrupt field.
function normalizeFrame(frame: Frame): Frame {
  if (frame.event === "messages/partial" || frame.event === "messages/complete")
    return { ...frame, event: "custom", data: { collabMessages: frame.data } }
  if (frame.event !== "values" || typeof frame.data !== "object" || frame.data === null)
    return frame
  const { __interrupt__, ...values } = frame.data as CollabAgentState
  return {
    ...frame,
    data: { ...values, interrupt: values.interrupt ?? __interrupt__?.[0]?.value ?? null },
  }
}

function isConnectionFailure(error: unknown) {
  const code = (error as { code?: string } | null)?.code
  return error instanceof TypeError || code === "ERR_NETWORK" || code === "ECONNABORTED"
}

async function reconnectDelay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}

export function createCollabTransport(
  auth: AuthClient,
  workspaceId: string,
  threadId: string,
  viewer: boolean,
): Transport {
  const { user, sessionVersion } = auth.store.getState()
  const key = `collab-stream:${user?.id}:${workspaceId}:${threadId}:${viewer ? "viewer" : "writer"}`
  const saved = readSession(key)?.split(":")
  let cursor = saved?.[0] && streamId.test(saved[0]) ? saved[0] : undefined
  let terminal = saved?.[1] === "end"
  const path = { thread_id: threadId }
  const options = workspaceOptions(auth, workspaceId)
  const url = `/api/v1/threads/${encodeURIComponent(threadId)}`

  function verifyScope() {
    const current = auth.store.getState()
    if (current.sessionVersion !== sessionVersion || current.currentWorkspaceId !== workspaceId)
      throw new Error("会话或工作空间已变更")
  }

  async function request(payload: Submission, replay: boolean, lastEventId?: string) {
    const transport = new FetchStreamTransport<CollabAgentState>({
      apiUrl: url + (replay ? "/stream" : "/runs/stream"),
      async onRequest(_url, init) {
        verifyScope()
        const token = await auth.ensureFreshAccessToken(120_000)
        payload.signal.throwIfAborted()
        verifyScope()
        const headers = new Headers({
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
          "X-Workspace-ID": workspaceId,
        })
        if (replay) {
          if (lastEventId) headers.set("Last-Event-ID", lastEventId)
          return { method: "GET", headers, signal: init.signal }
        }
        headers.set("Content-Type", "application/json")
        return { ...init, headers }
      },
      async fetch(resource: RequestInfo | URL, init?: RequestInit) {
        const response = await fetch(resource, init)
        if (response.ok) return response
        const detail = (await response.json().catch(() => null)) as {
          code?: string
          message?: string
        } | null
        throw new StreamRequestError(
          response.status,
          [detail?.code, detail?.message].filter(Boolean).join(" · ") ||
            `对话请求失败（${response.status}）`,
        )
      },
    })
    return transport.stream(payload)
  }

  async function* consume(frames: Awaited<ReturnType<typeof request>>) {
    for await (const frame of frames) {
      if (
        frame.event === "error" &&
        (frame.data as { error?: string } | null)?.error === "StreamCursorExpired"
      )
        throw new StreamRequestError(410, "流式续传记录已过期")
      if (frame.id && streamId.test(frame.id)) {
        cursor = frame.id
        terminal = frame.event === "end" || frame.event === "error"
        writeSession(key, `${cursor}:${terminal ? "end" : "open"}`)
      }
      if (frame.event !== "messages") yield normalizeFrame(frame)
      if (frame.event === "end" || frame.event === "error") return true
    }
    return false
  }

  async function checkpoint(signal: AbortSignal) {
    const { data } = await getThreadState({ ...options, path, signal })
    return normalizeFrame({ event: "values", data })
  }

  async function* stream(payload: Submission): AsyncGenerator<Frame> {
    const { signal } = payload
    const restoring = payload.input == null && payload.command == null
    if (!restoring) {
      if (viewer) throw new Error("当前工作空间为只读访问")
      try {
        // A failed response can still have started a run. Recover with GET.
        if (yield* consume(await request(payload, false))) return
      } catch (error) {
        signal.throwIfAborted()
        if (!isConnectionFailure(error)) throw error
      }
    }

    let restored = false
    for (const delay of [0, 400, 1000, 2000]) {
      if (delay) await reconnectDelay(delay, signal)
      signal.throwIfAborted()
      verifyScope()
      try {
        const state = await checkpoint(signal)
        const { data: thread } = await getThread({ ...options, path, signal })
        if (restoring && !restored) {
          yield state
          restored = true
        }

        const latest = thread.last_stream_id
        const hasNewWorkspaceEvents = Boolean(
          latest && streamId.test(latest) && (!cursor || before(cursor, latest)),
        )
        // Redis closes immediately when given a terminal ID. Start at the next
        // run's metadata marker when another run followed that cursor.
        const lastEventId = terminal ? undefined : cursor
        if (!lastEventId && !hasNewWorkspaceEvents) {
          if (restoring) return
          continue
        }

        try {
          if (yield* consume(await request(payload, true, lastEventId))) return
          if (cursor === lastEventId || terminal) {
            if (cursor) writeSession(key, `${cursor}:end`)
            terminal = true
            yield state
            return
          }
          if (!lastEventId && !cursor) {
            if (latest && streamId.test(latest)) {
              cursor = latest
              terminal = true
              writeSession(key, `${cursor}:end`)
            }
            yield state
            return
          }
        } catch (error) {
          if (!(error instanceof StreamRequestError) || error.status !== 410) throw error
          // Recover from an expired cursor at the newest retained ID. A fully
          // expired buffer still has a durable checkpoint.
          if (latest && streamId.test(latest) && latest !== lastEventId && !viewer) {
            cursor = latest
            terminal = false
            writeSession(key, `${cursor}:open`)
            yield state
            continue
          }
          terminal = true
          if (cursor) writeSession(key, `${cursor}:end`)
          yield state
          return
        }
      } catch (error) {
        signal.throwIfAborted()
        if (!isConnectionFailure(error)) throw error
      }
    }
    throw new Error("流式连接已中断，请重连")
  }

  return { stream: async (payload) => stream(payload) }
}

export function mergeStreamMessages(current: StreamMessage[], incoming: StreamMessage[]) {
  const next = [...current]
  for (const message of incoming) {
    const index = message.id ? next.findIndex((item) => item.id === message.id) : -1
    if (index < 0) next.push(message)
    else next[index] = message
  }
  return next
}
