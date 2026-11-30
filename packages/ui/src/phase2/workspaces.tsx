import { useState, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import * as collab from "@workspace/api-client/collab"
import { zCreateWorkspace, zWorkspaceRole, zMemberInfo } from "@workspace/api-client/collab/zod"
import { PermissionGate } from "../auth"
import { Input } from "../components/input"
import { Button } from "../components/button"
import { ListGroupHeader, ListRow, MetricStrip, MetricCell } from "../components/table"
import { StatusRing } from "../components/icons"
import {
  Action,
  Choices,
  Chip,
  Feedback,
  Field,
  Modal,
  Select,
  QueryStatus,
  useAction,
  useDomain,
} from "./common"

export function NewWorkspace({ close }: { close: () => void }) {
  const { options, store } = useDomain(),
    cache = useQueryClient(),
    action = useAction()
  return (
    <Modal
      title="新建课题组空间"
      description="创建新的课题组协作工作空间并切换至该空间。"
      close={close}
    >
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          const fields = new FormData(e.currentTarget)
          void action.run(async () => {
            const version = store.getState().sessionVersion
            const body = zCreateWorkspace.parse({ name: fields.get("name") })
            const { data } = await collab.createWorkspace({ ...options, body })
            const state = store.getState()
            if (state.sessionVersion !== version) return
            if (state.user) {
              state.setUser({ ...state.user, workspaces: [...(state.user.workspaces ?? []), data] })
              state.setCurrentWorkspaceId(data.id)
            }
            await cache.invalidateQueries({ queryKey: ["me"] })
            close()
          })
        }}
      >
        <Field label="空间名称">
          <Input name="name" required maxLength={128} />
        </Field>
        <Feedback error={action.error} />
        <Button type="submit" disabled={action.busy}>
          创建空间
        </Button>
      </form>
    </Modal>
  )
}

function Members({ space }: { space: collab.WorkspaceInfo }) {
  const { options, store } = useDomain(),
    role = store((s) => s.user?.sys_role),
    owner = space.ws_role === "ws_owner" && role !== "auditor",
    cache = useQueryClient(),
    action = useAction()
  const [adding, setAdding] = useState(false),
    [search, setSearch] = useState("")
  const queryKey = ["members", space.id],
    scope = { ...options, path: { ws_id: space.id }, headers: { "X-Workspace-ID": space.id } }
  const members = useQuery({
    queryKey,
    queryFn: async () => (await collab.listMembers(scope)).data,
  })
  const directory = useQuery({
    queryKey: ["directory", search],
    enabled: adding && role === "sys_admin",
    queryFn: async () => (await collab.listUsers({ ...options, query: { q: search } })).data,
  })
  async function refresh() {
    await Promise.all([
      cache.invalidateQueries({ queryKey }),
      cache.invalidateQueries({ queryKey: ["me"] }),
    ])
  }
  return (
    <>
      <ListGroupHeader>
        <StatusRing state="done" />
        课题组空间成员管理 <span className="font-mono tabular-nums">{members.data?.length}</span>
        {owner && (
          <Action
            className="ml-auto"
            onClick={() => {
              action.reset()
              setAdding(true)
            }}
          >
            添加成员
          </Action>
        )}
      </ListGroupHeader>
      <QueryStatus
        pending={members.isPending}
        error={members.error}
        empty={members.data?.length === 0}
        onRetry={() => void members.refetch()}
      />
      {!adding && <Feedback error={action.error} />}
      {members.data?.map((member) => {
        const request = { ...scope, path: { ...scope.path, member_user_id: member.user_id } }
        return (
          <ListRow key={member.user_id} className="flex-wrap gap-3">
            <span className="font-mono text-[13px] leading-[20px]">{member.user_id}</span>
            <div className="flex items-center gap-2">
              {owner ? (
                <>
                  <Select
                    aria-label={member.user_id + " 空间角色"}
                    className="h-8"
                    value={member.ws_role}
                    disabled={action.busy}
                    onChange={(e) => {
                      const ws_role = zWorkspaceRole.parse(e.target.value)
                      void action.run(async () => {
                        await collab.updateMember({ ...request, body: { ws_role } })
                        await refresh()
                      })
                    }}
                  >
                    <Choices items={zWorkspaceRole.options} />
                  </Select>
                  <Action
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        await collab.removeMember(request)
                        await refresh()
                      })
                    }
                  >
                    移除
                  </Action>
                </>
              ) : (
                <Chip mono>{member.ws_role}</Chip>
              )}
            </div>
          </ListRow>
        )
      })}
      {adding && owner && (
        <Modal
          title="添加成员"
          description="将已有账号加入当前课题组空间并授予空间角色。"
          close={() => setAdding(false)}
        >
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              const fields = new FormData(e.currentTarget)
              void action.run(async () => {
                const body = zMemberInfo.parse(Object.fromEntries(fields))
                await collab.addMember({ ...scope, body })
                await refresh()
                setAdding(false)
              })
            }}
          >
            <Field label="成员 UUID">
              <Input
                required
                name="user_id"
                className="font-mono"
                list="directory"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </Field>
            {role === "sys_admin" && (
              <>
                <datalist id="directory">
                  {directory.data?.items.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name} · @{u.username}
                    </option>
                  ))}
                </datalist>
                <Feedback error={directory.error} />
              </>
            )}
            <Field label="空间角色">
              <Select name="ws_role" defaultValue="ws_viewer">
                <Choices items={zWorkspaceRole.options} />
              </Select>
            </Field>
            <Feedback error={action.error} />
            <Button type="submit" disabled={action.busy}>
              确认添加
            </Button>
          </form>
        </Modal>
      )}
    </>
  )
}

export function Home() {
  const { domain, sdk, options, store } = useDomain(),
    user = store((s) => s.user),
    id = store((s) => s.currentWorkspaceId),
    space = user?.workspaces?.find((w) => w.id === id)
  const health = useQuery({
    queryKey: ["health"],
    enabled: domain === "kb",
    queryFn: async () => (await sdk.getHealth(options)).data,
  })
  const readOnly = <Chip dot="muted">只读访问</Chip>
  const metrics: Array<[string, ReactNode, boolean?]> =
    domain === "collab"
      ? [
          ["当前工作空间", space?.name ?? "—"],
          ["空间类型", space?.ws_type ?? "—", true],
          ["空间角色", space?.ws_role ?? "—", true],
          ["系统角色", user?.sys_role, true],
          [
            "数据隔离",
            <Chip key="rls" dot="emerald" mono>
              FORCE RLS
            </Chip>,
          ],
          [
            "写入权限",
            <PermissionGate
              key="write"
              allowSysRoles={["sys_admin", "researcher"]}
              allowWsRoles={["ws_owner", "ws_editor"]}
              fallback={readOnly}
            >
              <Chip dot="emerald">允许写入</Chip>
            </PermissionGate>,
          ],
        ]
      : [
          ["系统角色", user?.sys_role, true],
          [
            "写入与复核",
            <PermissionGate
              key="review"
              allowSysRoles={["kb_admin", "kb_editor"]}
              fallback={readOnly}
            >
              <Chip dot="emerald">允许写入与复核</Chip>
            </PermissionGate>,
          ],
          [
            "服务健康",
            <Chip key="health" dot={health.data ? "emerald" : health.error ? "rose" : "muted"}>
              {health.data?.status ?? (health.error ? "服务异常" : "检查中")}
            </Chip>,
          ],
          ["服务版本", health.data?.version ?? "—", true],
        ]
  return (
    <>
      <ListGroupHeader>{domain === "collab" ? "空间与权限概览" : "平台就绪概览"}</ListGroupHeader>
      <MetricStrip className="auto-cols-[minmax(8rem,1fr)] overflow-x-auto">
        {metrics.map(([label, value, mono]) => (
          <MetricCell key={label}>
            <p className="mb-2 text-[12px] leading-[18px] text-muted-foreground">{label}</p>
            <div
              className={
                mono
                  ? "font-mono text-[14px] leading-[21px] font-medium tabular-nums"
                  : "text-[14px] leading-[21px] font-medium tabular-nums"
              }
            >
              {value}
            </div>
          </MetricCell>
        ))}
      </MetricStrip>
      {domain === "kb" && <Feedback error={health.error} onRetry={() => void health.refetch()} />}
      {space?.ws_type === "team" && <Members key={space.id} space={space} />}
    </>
  )
}
