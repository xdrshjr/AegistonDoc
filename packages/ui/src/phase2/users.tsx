import { Fragment, useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import * as collab from "@workspace/api-client/collab"
import * as kb from "@workspace/api-client/kb"
import {
  zCollabRole,
  zCreateUserCollabRole,
  zCollabInviteRequest,
  zPatchUserCollabRole,
  zWorkspaceRole,
} from "@workspace/api-client/collab/zod"
import {
  zKbRole,
  zCreateUserKbRole,
  zInviteRequestKbRole,
  zPatchUserKbRole,
} from "@workspace/api-client/kb/zod"
import { Input } from "../components/input"
import { Button } from "../components/button"
import { AvatarCircle } from "../components/badge"
import { StatusRing, LoadBars, Icons, IconSlot } from "../components/icons"
import { TopbarContent } from "../components/sidebar"
import { TabsContent } from "../components/tabs"
import { ListGroupHeader, ListRow } from "../components/table"
import {
  Action,
  Choices,
  Chip,
  Feedback,
  Field,
  Modal,
  PageControls,
  QueryStatus,
  Segments,
  Select,
  useAction,
  useDomain,
} from "./common"

type Receipt = collab.ReceiptCollabRole | kb.ReceiptKbRole
type DialogKind = "新建成员" | "签发邀请码" | "CSV 批量导入"
const csvHeader = "username,display_name,department,sys_role"

function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob(["\ufeff", content], { type: "text/csv;charset=utf-8" }))
  const a = document.createElement("a")
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function csvCell(value: string) {
  return '"' + value.replaceAll('"', '""') + '"'
}

function Copy({ text, label }: { text: string; label: string }) {
  const action = useAction(),
    [copied, setCopied] = useState(false)
  return (
    <>
      <Action
        aria-label={label}
        onClick={() =>
          void action.run(async () => {
            await navigator.clipboard.writeText(text)
            setCopied(true)
          })
        }
      >
        <IconSlot>
          <Icons.Copy />
        </IconSlot>
        {copied ? "已复制" : label}
      </Action>
      <Feedback error={action.error} />
    </>
  )
}

function Receipts({ rows, batch, close }: { rows: Receipt[]; batch: boolean; close: () => void }) {
  const csv = [
    "username,display_name,sys_role,initial_password",
    ...rows.map(({ user, initial_password }) =>
      [user.username, user.display_name, user.sys_role, initial_password].map(csvCell).join(","),
    ),
  ].join("\r\n")
  return (
    <Modal
      title={batch ? "批量导入密码回执清单" : "一次性初始密码回执"}
      description="初始密码仅显示一次，请在关闭前妥善保存或导出。"
      close={close}
    >
      {rows.map((r) => (
        <ListRow key={r.user.id} className="px-0">
          <span className="font-medium">{r.user.username}</span>
          <code className="font-mono text-[13px] leading-[20px]">{r.initial_password}</code>
        </ListRow>
      ))}
      <div className="flex justify-end gap-2">
        <Copy
          label={batch ? "复制全部" : "复制密码"}
          text={batch ? csv : (rows[0]?.initial_password ?? "")}
        />
        <Action size="sm" variant="surface" onClick={() => download("密码回执.csv", csv)}>
          <IconSlot>
            <Icons.Download />
          </IconSlot>
          下载密码回执 CSV
        </Action>
      </div>
    </Modal>
  )
}

function AccountDialog({
  kind,
  close,
  success,
}: {
  kind: DialogKind
  close: () => void
  success: (rows?: Receipt[]) => void
}) {
  const { domain, options, sdk, store } = useDomain(),
    roles = domain === "collab" ? zCollabRole.options : zKbRole.options,
    spaces = store((s) => s.user?.workspaces),
    action = useAction(),
    [target, setTarget] = useState(""),
    [file, setFile] = useState<File | null>(null)
  const descriptions: Record<DialogKind, string> = {
    新建成员: "创建成员账号并签发一次性初始密码。",
    签发邀请码: "生成受控邀请码并指定预设角色与有效期。",
    "CSV 批量导入": "按模板上传 CSV 文件批量创建成员账号。",
  }
  return (
    <Modal
      title={kind}
      description={descriptions[kind]}
      close={() => {
        if (!action.busy) close()
      }}
    >
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget),
            fields = Object.fromEntries(form)
          void action.run(async () => {
            if (kind === "CSV 批量导入") {
              if (!(file instanceof File) || !file.size) throw new Error("请选择 CSV 文件")
              success((await sdk.importUsersCsv({ ...options, body: { file } })).data)
              return
            }
            if (kind === "新建成员") {
              const result =
                domain === "collab"
                  ? await collab.createUser({
                      ...options,
                      body: zCreateUserCollabRole.parse(fields),
                    })
                  : await kb.createUser({ ...options, body: zCreateUserKbRole.parse(fields) })
              success([result.data])
              return
            }
            const invite = {
              ...fields,
              max_uses: Number(fields.max_uses),
              expires_at: fields.expires_at
                ? new Date(String(fields.expires_at)).toISOString()
                : undefined,
              target_workspace_id: target || undefined,
              target_ws_role: target ? fields.target_ws_role : undefined,
            }
            if (domain === "collab")
              await collab.createInviteCode({
                ...options,
                body: zCollabInviteRequest.parse(invite),
              })
            else await kb.createInviteCode({ ...options, body: zInviteRequestKbRole.parse(invite) })
            success()
          })
        }}
      >
        {kind === "CSV 批量导入" ? (
          <>
            <p className="text-[13px] leading-[20px] text-muted-foreground">CSV 表头</p>
            <code className="block rounded-[6px] bg-secondary px-3 py-2 font-mono text-[13px] leading-[20px]">
              {csvHeader}
            </code>
            <Field label="CSV 文件">
              <Input
                type="file"
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                name="file"
                accept=".csv,text/csv"
              />
            </Field>
            <Action
              size="sm"
              className="w-fit"
              onClick={() =>
                download(
                  "成员导入模板.csv",
                  csvHeader +
                    "\r\n" +
                    "sample,示例成员,研究部," +
                    (domain === "kb" ? "kb_viewer" : "researcher"),
                )
              }
            >
              下载示例 CSV 模板
            </Action>
          </>
        ) : (
          <>
            {kind === "新建成员" && (
              <>
                <Field label="工号">
                  <Input name="username" required />
                </Field>
                <Field label="姓名">
                  <Input name="display_name" required />
                </Field>
                <Field label="部门">
                  <Input name="department" />
                </Field>
              </>
            )}
            <Field label={kind === "新建成员" ? "系统角色" : "预设角色"}>
              <Select
                name={kind === "新建成员" ? "sys_role" : "preset_role"}
                defaultValue={domain === "kb" ? "kb_viewer" : "researcher"}
              >
                <Choices items={roles} />
              </Select>
            </Field>
            {kind === "签发邀请码" && (
              <>
                <Field label="使用上限">
                  <Input
                    name="max_uses"
                    type="number"
                    min={1}
                    max={2147483647}
                    className="font-mono tabular-nums"
                    required
                    defaultValue={1}
                  />
                </Field>
                <Field label="到期时间（可选）">
                  <Input type="datetime-local" name="expires_at" />
                </Field>
                {domain === "collab" && (
                  <Field label="目标课题组">
                    <Select value={target} onChange={(e) => setTarget(e.target.value)}>
                      <option value="">无</option>
                      {spaces
                        ?.filter((w) => w.ws_type === "team" && w.ws_role === "ws_owner")
                        .map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                    </Select>
                  </Field>
                )}
                {target && (
                  <Field label="目标空间角色">
                    <Select name="target_ws_role" defaultValue="ws_viewer">
                      <Choices items={zWorkspaceRole.options} />
                    </Select>
                  </Field>
                )}
              </>
            )}
          </>
        )}
        <Feedback error={action.error} />
        <Button type="submit" disabled={action.busy || (kind === "CSV 批量导入" && !file)}>
          {kind === "签发邀请码" ? "确认签发" : kind === "新建成员" ? "创建账号" : "导入成员"}
        </Button>
      </form>
    </Modal>
  )
}

export function UsersPage() {
  const { domain, options, sdk, store } = useDomain(),
    self = store((s) => s.user?.id),
    roles = domain === "collab" ? zCollabRole.options : zKbRole.options
  const [tab, setTab] = useState("成员账号"),
    [q, search] = useState(""),
    [page, setPage] = useState(1),
    [dialog, setDialog] = useState<DialogKind | null>(null),
    [receipt, setReceipt] = useState<{ rows: Receipt[]; batch: boolean } | null>(null),
    action = useAction(),
    cache = useQueryClient()
  const accounts = tab === "成员账号",
    users = useQuery({
      queryKey: ["users", domain, q, page],
      enabled: accounts,
      queryFn: async () =>
        (await sdk.listUsers({ ...options, query: { q, page, page_size: 20 } })).data,
    }),
    invites = useQuery({
      queryKey: ["invites", domain, page],
      enabled: !accounts,
      queryFn: async () =>
        (await sdk.listInviteCodes({ ...options, query: { page, page_size: 20 } })).data,
    })
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (accounts) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [accounts])
  function refreshUsers() {
    return cache.invalidateQueries({ queryKey: ["users"] })
  }
  function patch(id: string, values: { sys_role?: string; status?: "disabled" | "active" }) {
    void action.run(async () => {
      const request = { ...options, path: { user_id: id } }
      if (domain === "collab")
        await collab.updateUser({ ...request, body: zPatchUserCollabRole.parse(values) })
      else await kb.updateUser({ ...request, body: zPatchUserKbRole.parse(values) })
      await refreshUsers()
      if (id === self) await cache.invalidateQueries({ queryKey: ["me"] })
    })
  }
  const list = accounts ? users : invites
  const hasSearch = accounts && q.trim().length > 0
  function clearSearch() {
    search("")
    setPage(1)
  }
  return (
    <>
      <TopbarContent
        actions={
          <>
            <Action size="sm" onClick={() => setDialog("签发邀请码")}>
              <IconSlot>
                <Icons.Key />
              </IconSlot>
              签发邀请码
            </Action>
            <Action size="sm" onClick={() => setDialog("CSV 批量导入")}>
              <IconSlot>
                <Icons.Upload />
              </IconSlot>
              CSV 批量导入
            </Action>
            <Button size="sm" onClick={() => setDialog("新建成员")}>
              <IconSlot>
                <Icons.Plus />
              </IconSlot>
              新建成员
            </Button>
          </>
        }
      />
      <Segments
        items={["成员账号", "受控邀请码"]}
        value={tab}
        change={(v) => {
          setTab(v)
          setPage(1)
        }}
        variant="topbar"
      >
        <TabsContent key={tab} value={tab} className="mt-0 focus-visible:ring-inset">
          {accounts && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-1.5">
              <Input
                aria-label="搜索成员"
                placeholder="搜索成员…"
                className="h-8 w-44 text-[13px] leading-[20px]"
                value={q}
                onChange={(e) => {
                  search(e.target.value)
                  setPage(1)
                }}
              />
              {hasSearch && (
                <Action size="sm" variant="outline" onClick={clearSearch}>
                  清除筛选
                </Action>
              )}
            </div>
          )}
          <Feedback error={action.error} />
          <QueryStatus
            pending={list.isPending}
            error={list.error}
            empty={list.data?.items.length === 0}
            onRetry={() => void list.refetch()}
            filtered={hasSearch}
            onResetFilters={clearSearch}
          />
          {accounts ? (
            [true, false].map((active) => {
              const rows = users.data?.items.filter((u) => (u.status === "active") === active) ?? []
              return (
                <Fragment key={String(active)}>
                  <ListGroupHeader>
                    <StatusRing state={active ? "done" : "blocked"} />
                    {active ? "正常启用成员" : "已封停与锁定成员"}{" "}
                    <span className="font-mono tabular-nums">{rows.length}</span>
                  </ListGroupHeader>
                  {rows.map((u) => (
                    <ListRow key={u.id} className="flex-wrap gap-3">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <AvatarCircle text={u.display_name.slice(0, 2)} />
                        <span className="font-medium">{u.display_name}</span>
                        <span className="text-[12px] leading-[18px] text-muted-foreground">
                          @{u.username}
                        </span>
                        {u.must_change_password && <Chip dot="amber">首次登录待改密</Chip>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {u.department && (
                          <span className="text-[12px] leading-[18px] text-muted-foreground">
                            {u.department}
                          </span>
                        )}
                        <Select
                          aria-label={u.username + " 系统角色"}
                          className="h-8"
                          value={u.sys_role}
                          disabled={action.busy}
                          onChange={(e) => patch(u.id, { sys_role: e.target.value })}
                        >
                          <Choices items={roles} />
                        </Select>
                        <Action
                          disabled={action.busy}
                          onClick={() =>
                            void action.run(async () => {
                              const { data } = await sdk.resetPassword({
                                ...options,
                                path: { user_id: u.id },
                              })
                              setReceipt({ rows: [data], batch: false })
                              await refreshUsers()
                            })
                          }
                        >
                          重置密码
                        </Action>
                        <Action
                          disabled={self === u.id || action.busy}
                          onClick={() => patch(u.id, { status: active ? "disabled" : "active" })}
                        >
                          {active ? "封停" : "恢复"}
                        </Action>
                      </div>
                    </ListRow>
                  ))}
                </Fragment>
              )
            })
          ) : (
            <>
              <ListGroupHeader>
                <IconSlot>
                  <Icons.Key />
                </IconSlot>
                受控邀请码
              </ListGroupHeader>
              {invites.data?.items.map((i) => {
                const max = i.max_uses ?? 1,
                  status = i.revoked_at
                    ? "已吊销"
                    : i.expires_at &&
                        Date.parse(i.expires_at) <= Math.max(now, invites.dataUpdatedAt)
                      ? "已过期"
                      : i.used_count >= max
                        ? "已用尽"
                        : "有效"
                return (
                  <ListRow key={i.id} className="flex-wrap gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium">{i.code}</span>
                      <Copy label="复制邀请码" text={i.code} />
                      <Chip mono>{i.preset_role}</Chip>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-[18px] tabular-nums">
                        <LoadBars
                          used={i.used_count}
                          max={max}
                          label={`已使用 ${i.used_count} / ${max}${i.used_count >= max ? "（已满）" : ""}`}
                        />
                        <span>
                          {i.used_count} / {max}
                        </span>
                      </span>
                      {"target_workspace_id" in i && i.target_workspace_id && (
                        <Chip mono>
                          {i.target_workspace_id} · {i.target_ws_role}
                        </Chip>
                      )}
                      <span className="font-mono text-[12px] leading-[18px] text-muted-foreground tabular-nums">
                        {i.expires_at ?? "长期有效"}
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-[12px] leading-[18px]">
                        <StatusRing state={status === "有效" ? "done" : "blocked"} />
                        {status}
                      </span>
                      <Action
                        disabled={status !== "有效" || action.busy}
                        onClick={() =>
                          void action.run(async () => {
                            await sdk.revokeInviteCode({ ...options, path: { invite_id: i.id } })
                            await cache.invalidateQueries({ queryKey: ["invites"] })
                          })
                        }
                      >
                        吊销
                      </Action>
                    </div>
                  </ListRow>
                )
              })}
            </>
          )}
          <PageControls page={page} total={list.data?.total ?? 0} change={setPage} />
        </TabsContent>
      </Segments>
      {dialog && (
        <AccountDialog
          kind={dialog}
          close={() => setDialog(null)}
          success={(rows) => {
            setDialog(null)
            if (rows) {
              setReceipt({ rows, batch: dialog === "CSV 批量导入" })
              void refreshUsers()
            } else {
              setTab("受控邀请码")
              setPage(1)
              void cache.invalidateQueries({ queryKey: ["invites"] })
            }
          }}
        />
      )}
      {receipt && <Receipts {...receipt} close={() => setReceipt(null)} />}
    </>
  )
}
