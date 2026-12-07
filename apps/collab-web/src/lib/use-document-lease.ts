import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  acquireDocumentLease,
  getDocumentLease,
  releaseDocumentLease,
  type GrantedDocumentLease,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { useAction } from "@workspace/ui/workbench/common"
import { documentOptions, workspaceKeys, type WorkspaceOptions } from "./collab-api"

const ttlSeconds = 120

export function useDocumentLease(options: WorkspaceOptions, docId: string, writable: boolean) {
  const { store } = useAuthClient()
  const workspaceId = options.headers["X-Workspace-ID"]
  const [grant, setGrant] = useState<GrantedDocumentLease>()
  const grantRef = useRef<GrantedDocumentLease>(undefined)
  const lifetime = useRef<AbortController>(undefined)
  const action = useAction()
  const [expired, setExpired] = useState(false)
  const [renewalError, setRenewalError] = useState<unknown>(null)
  const lease = useQuery({
    queryKey: [...workspaceKeys(workspaceId), "lease", docId],
    queryFn: async ({ signal }) =>
      (await getDocumentLease({ ...documentOptions(options, docId), signal })).data.lease,
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
  })

  function update(next?: GrantedDocumentLease) {
    grantRef.current = next
    setGrant(next)
  }

  function mayRelease(sessionVersion: number) {
    const state = store.getState()
    const role = state.user?.workspaces?.find((space) => space.id === workspaceId)?.ws_role
    return state.sessionVersion === sessionVersion && (role === "ws_owner" || role === "ws_editor")
  }

  function currentToken() {
    const current = grantRef.current
    return writable && current && Date.parse(current.expires_at) > Date.now()
      ? current.lease_token
      : undefined
  }

  async function acquire(refreshDocument: () => Promise<void>) {
    const scope = lifetime.current
    if (!writable || !scope || currentToken()) return
    await action.run(async () => {
      const session = store.getState().sessionVersion
      const { data } = await acquireDocumentLease({
        ...documentOptions(options, docId),
        body: { ttl_seconds: ttlSeconds },
      })
      try {
        scope.signal.throwIfAborted()
        await refreshDocument()
        scope.signal.throwIfAborted()
      } catch (error) {
        if (mayRelease(session))
          await releaseDocumentLease(documentOptions(options, docId, data.lease_token)).catch(
            () => undefined,
          )
        if (!scope.signal.aborted) throw error
        return
      }
      update(data)
      setExpired(false)
      setRenewalError(null)
      void lease.refetch()
    })
  }

  async function release() {
    const token = currentToken()
    if (!token) return
    await action.run(async () => {
      await releaseDocumentLease(documentOptions(options, docId, token))
      update()
      setRenewalError(null)
      void lease.refetch()
    })
  }

  const renew = useEffectEvent(async (current: GrantedDocumentLease) => {
    if (grantRef.current !== current || action.busy || !currentToken()) return false
    try {
      const { data } = await acquireDocumentLease({
        ...documentOptions(options, docId),
        body: { ttl_seconds: ttlSeconds, lease_token: current.lease_token },
      })
      if (grantRef.current === current) {
        update(data)
        setRenewalError(null)
      }
      return true
    } catch (error) {
      if (grantRef.current === current) {
        const status = (error as { response?: { status?: number } }).response?.status
        if (status === 409 || status === 403) {
          update()
          setExpired(true)
          void lease.refetch()
        }
        setRenewalError(error)
      }
      return false
    }
  })

  const expire = useEffectEvent((current: GrantedDocumentLease) => {
    if (grantRef.current !== current) return
    update()
    setExpired(true)
    void lease.refetch()
  })

  useEffect(() => {
    if (!writable || !grant) return
    const remaining = Date.parse(grant.expires_at) - Date.now()
    let active = true
    let renewal: ReturnType<typeof setTimeout>
    async function attempt(current: GrantedDocumentLease) {
      const success = await renew(current)
      if (active && !success) renewal = setTimeout(() => void attempt(current), 5000)
    }
    renewal = setTimeout(() => void attempt(grant), Math.max(0, remaining - 45_000))
    const expiry = setTimeout(() => expire(grant), Math.max(0, remaining))
    return () => {
      active = false
      clearTimeout(renewal)
      clearTimeout(expiry)
    }
  }, [grant, writable])

  const releaseOnExit = useEffectEvent((sessionVersion: number) => {
    const current = grantRef.current
    grantRef.current = undefined
    if (current && mayRelease(sessionVersion)) {
      void releaseDocumentLease(documentOptions(options, docId, current.lease_token)).catch(() => {
        // Redis expires the lease if the tab is already offline.
      })
    }
  })

  useEffect(() => {
    if (!writable) return
    const scope = new AbortController()
    lifetime.current = scope
    const sessionVersion = store.getState().sessionVersion
    return () => {
      scope.abort()
      releaseOnExit(sessionVersion)
    }
  }, [store, writable])

  return {
    token: writable ? grant?.lease_token : undefined,
    currentToken,
    status: grant ?? lease.data,
    pending: lease.isPending,
    error: action.error ?? renewalError ?? lease.error,
    busy: action.busy,
    expired,
    retry: lease.refetch,
    acquire,
    release,
  }
}
