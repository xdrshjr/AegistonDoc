import { useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  createServiceApiKey,
  listServiceApiKeys,
  revokeServiceApiKey,
  rotateServiceApiKey,
  type ServiceApiKeyInfo,
  type ServiceApiKeyReceipt,
} from "@workspace/api-client/kb"
import { zCreateServiceApiKeyRequest, zServiceKeyScope } from "@workspace/api-client/kb/zod"
import { SysRoleGuard } from "@workspace/ui/auth"
import { Alert } from "@workspace/ui/components/alert"
import { StatusRing } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { Switch } from "@workspace/ui/components/switch"
import { MetricStrip, TableCell, TableRow } from "@workspace/ui/components/table"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Feedback,
  Field,
  Modal,
  PageControls,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"
import { FormDialog, KbTable, Metric } from "../components/kb-controls"
import { fieldText, numeric, pageSize, useKbOptions } from "../lib/kb-api"
import { collectPages } from "../lib/paginated"

const queryKey = ["kb", "admin", "service-keys"] as const
const states = {
  active: { ring: "done", dot: "emerald" },
  expired: { ring: "warning", dot: "amber" },
  revoked: { ring: "blocked", dot: "rose" },
} as const

function keyState(key: ServiceApiKeyInfo, now: number) {
  if (key.revoked_at) return "revoked"
  return key.expires_at && Date.parse(key.expires_at) <= now ? "expired" : "active"
}

function KeyIssueDialog({
  close,
  issued,
}: {
  close: () => void
  issued: (receipt: ServiceApiKeyReceipt) => void
}) {
  const options = useKbOptions()
  return (
    <FormDialog
      title="签发服务密钥"
      submit="确认签发"
      close={close}
      save={async (fields) => {
        const rawExpiry = fieldText(fields, "expires_at")
        const expiresAt = rawExpiry ? new Date(rawExpiry) : undefined
        if (expiresAt && !(expiresAt.getTime() > Date.now()))
          throw new Error("过期时间必须晚于当前时间")
        const scopes = fields.getAll("scopes")
        if (scopes.length === 0) throw new Error("请至少选择一个授权范围")
        const body = zCreateServiceApiKeyRequest.parse({
          name: fieldText(fields, "name").trim(),
          scopes,
          rate_limit_rpm: Number(fields.get("rate_limit_rpm")),
          allowed_ips: fieldText(fields, "allowed_ips")
            .split(/\r?\n/)
            .map((ip) => ip.trim())
            .filter(Boolean),
          expires_at: expiresAt?.toISOString(),
        })
        const { data } = await createServiceApiKey({ ...options, body })
        issued(data)
      }}
    >
      <Field label="名称">
        <Input name="name" required maxLength={128} />
      </Field>
      <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-1 text-xs text-[var(--fg-secondary)]">授权范围</legend>
        {zServiceKeyScope.options.map((scope) => (
          <label key={scope} className="flex items-center gap-1">
            <input
              name="scopes"
              type="checkbox"
              value={scope}
              defaultChecked
              className="accent-primary"
            />{" "}
            {scope}
          </label>
        ))}
      </fieldset>
      <Field label="限流 (RPM)">
        <Input
          className={numeric}
          name="rate_limit_rpm"
          type="number"
          min={1}
          max={60000}
          defaultValue={120}
          required
        />
      </Field>
      <Field label="IP 白名单（每行一个 IP 或 CIDR）">
        <Textarea className={numeric} name="allowed_ips" rows={3} />
      </Field>
      <Field label="过期时间（本地时间）">
        <Input className={numeric} name="expires_at" type="datetime-local" />
      </Field>
    </FormDialog>
  )
}

function KeyReceipt({ receipt, close }: { receipt: ServiceApiKeyReceipt; close: () => void }) {
  const copy = useAction()
  const [copied, setCopied] = useState(false)
  return (
    <Modal title="一次性明文凭证" close={close}>
      <Alert variant="warning">
        明文 api_key 仅展示这一次。关闭后系统仅保留哈希值，无法找回。请复制到安全的凭证存储。
      </Alert>
      <p>{receipt.key.name}</p>
      <code
        className={
          "block rounded-[6px] border border-[var(--line-subtle)] bg-[var(--bg-subtle)] p-3 text-[13px] leading-[20px] break-all select-all " +
          numeric
        }
      >
        {receipt.api_key}
      </code>
      <Action
        variant="outline"
        disabled={copy.busy}
        onClick={() =>
          void copy.run(async () => {
            if (!navigator.clipboard?.writeText)
              throw new Error("当前浏览器无法访问剪贴板，请选中密钥手动复制")
            await navigator.clipboard.writeText(receipt.api_key)
            setCopied(true)
          })
        }
      >
        {copied ? "已复制" : "复制密钥"}
      </Action>
      <Feedback error={copy.error} />
      <p className="text-xs text-[var(--fg-secondary)]">
        请求头 <code className={numeric}>{"X-KB-API-Key: <api_key>"}</code>
      </p>
    </Modal>
  )
}

type ConfirmKey = { kind: "rotate" | "revoke"; key: ServiceApiKeyInfo }

function KeysWorkbench() {
  const options = useKbOptions()
  const cache = useQueryClient()
  const [includeRevoked, setIncludeRevoked] = useState(true)
  const [page, setPage] = useState(1)
  const [issue, setIssue] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmKey>()
  const [receipt, setReceipt] = useState<ServiceApiKeyReceipt>()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const listing = useQuery({
    queryKey: [...queryKey, "list", includeRevoked, page],
    queryFn: async ({ signal }) =>
      (
        await listServiceApiKeys({
          ...options,
          signal,
          query: { include_revoked: includeRevoked, page, page_size: pageSize },
        })
      ).data,
  })
  const completePage =
    includeRevoked && page === 1 && listing.data && listing.data.total <= listing.data.items.length
  const summary = useQuery({
    queryKey: [...queryKey, "summary"],
    queryFn: ({ signal }) =>
      collectPages(
        async (page, page_size) =>
          (
            await listServiceApiKeys({
              ...options,
              signal,
              query: { include_revoked: true, page, page_size },
            })
          ).data,
      ),
    enabled: Boolean(listing.data && !completePage),
  })
  const refresh = () => {
    setNow(Date.now())
    return cache.invalidateQueries({ queryKey })
  }
  const all = completePage ? listing.data?.items : summary.data
  const showReceipt = (data: ServiceApiKeyReceipt) => {
    setReceipt(data)
    void refresh()
  }
  return (
    <>
      <TopbarContent
        actions={
          <>
            <label className="inline-flex items-center gap-2 text-[13px] leading-[20px] font-medium">
              <Switch
                aria-label="显示已吊销"
                checked={includeRevoked}
                onCheckedChange={(checked) => {
                  setIncludeRevoked(checked)
                  setPage(1)
                }}
              />
              显示已吊销
            </label>
            <Action
              size="sm"
              disabled={listing.isFetching || summary.isFetching}
              onClick={() => void refresh()}
            >
              刷新
            </Action>
            <Action size="sm" variant="default" onClick={() => setIssue(true)}>
              签发密钥
            </Action>
          </>
        }
      />
      <MetricStrip>
        <Metric label="密钥总数">{all?.length ?? "—"}</Metric>
        <Metric label="有效密钥数">
          {all?.filter((key) => keyState(key, now) === "active").length ?? "—"}
        </Metric>
        <Metric label="已吊销数">
          {all?.filter((key) => keyState(key, now) === "revoked").length ?? "—"}
        </Metric>
      </MetricStrip>
      <Feedback error={!completePage && summary.error} onRetry={() => void refresh()} />
      <QueryStatus
        pending={listing.isPending}
        error={listing.error}
        empty={listing.data?.items.length === 0}
        onRetry={() => void refresh()}
      />
      {listing.data && listing.data.items.length > 0 && (
        <KbTable
          label="服务密钥"
          columns={[
            "名称",
            "密钥前缀",
            "授权范围",
            { label: "限流", numeric: true },
            "IP 白名单",
            "过期时间",
            "最近调用",
            "状态",
            "操作",
          ]}
        >
          {listing.data.items.map((key) => {
            const state = keyState(key, now)
            return (
              <TableRow key={key.id}>
                <TableCell className="font-medium">{key.name}</TableCell>
                <TableCell className={numeric}>{key.key_prefix}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {key.scopes.map((scope) => (
                      <Chip key={scope}>{scope}</Chip>
                    ))}
                  </div>
                </TableCell>
                <TableCell className={`text-right ${numeric}`}>{key.rate_limit_rpm} RPM</TableCell>
                <TableCell className={numeric}>
                  {key.allowed_ips.length ? key.allowed_ips.join(", ") : "不限"}
                </TableCell>
                <TableCell className={numeric}>
                  {key.expires_at ? new Date(key.expires_at).toLocaleString() : "—"}
                </TableCell>
                <TableCell className={numeric}>
                  {key.last_used_at ? new Date(key.last_used_at).toLocaleString() : "—"}
                </TableCell>
                <TableCell>
                  <span className="inline-flex items-center gap-1.5">
                    <StatusRing state={states[state].ring} />{" "}
                    <Chip dot={states[state].dot}>{state}</Chip>
                  </span>
                </TableCell>
                <TableCell>
                  <Action
                    disabled={state === "revoked"}
                    onClick={() => setConfirm({ kind: "rotate", key })}
                  >
                    轮换
                  </Action>
                  <Action
                    disabled={state === "revoked"}
                    onClick={() => setConfirm({ kind: "revoke", key })}
                  >
                    吊销
                  </Action>
                </TableCell>
              </TableRow>
            )
          })}
        </KbTable>
      )}
      {listing.data && <PageControls page={page} total={listing.data.total} change={setPage} />}
      {issue && <KeyIssueDialog close={() => setIssue(false)} issued={showReceipt} />}
      {confirm && (
        <FormDialog
          title={confirm.kind === "rotate" ? "轮换服务密钥" : "吊销服务密钥"}
          description={
            confirm.kind === "rotate"
              ? "此操作不可撤销。轮换将立即作废旧密钥并生成新凭证。"
              : "此操作不可撤销。吊销后所有使用该密钥的请求将被拒绝。"
          }
          submit={confirm.kind === "rotate" ? "确认轮换" : "确认吊销"}
          destructive={confirm.kind === "revoke"}
          close={() => setConfirm(undefined)}
          save={async () => {
            const path = { key_id: confirm.key.id }
            if (confirm.kind === "rotate") {
              const { data } = await rotateServiceApiKey({ ...options, path })
              showReceipt(data)
            } else {
              await revokeServiceApiKey({ ...options, path })
              if (!includeRevoked && page > 1 && listing.data?.items.length === 1) setPage(page - 1)
              await refresh()
            }
          }}
        >
          <p>
            「{confirm.key.name}」
            {confirm.kind === "rotate"
              ? "轮换后，旧密钥将立即失效。调用方需使用新密钥。"
              : "吊销后，该密钥将永久失效。"}
          </p>
        </FormDialog>
      )}
      {receipt && <KeyReceipt receipt={receipt} close={() => setReceipt(undefined)} />}
    </>
  )
}

export default function ServiceKeysPage() {
  return (
    <SysRoleGuard allow={["kb_admin"]}>
      <KeysWorkbench />
    </SysRoleGuard>
  )
}
