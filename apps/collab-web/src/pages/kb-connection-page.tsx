import { useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  deleteKbConnection,
  getKbConnection,
  saveKbConnection,
  testKbConnection,
  type KbConnectionView,
  type KbProbeResult,
} from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { StatusRing } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { Switch } from "@workspace/ui/components/switch"
import { ListGroupHeader, ListRow } from "@workspace/ui/components/table"
import {
  Action,
  Chip,
  Feedback,
  Field,
  Modal,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"

const queryKey = ["collab", "admin", "kb-connection"] as const
const sources = {
  database: "管理中心配置",
  env: "环境变量",
  unconfigured: "未配置",
}
const channels: Record<string, string> = { keyword: "关键词", vector: "向量", graph: "图谱" }
const channelStates: Record<string, string> = {
  ok: "正常",
  disabled: "停用",
  unconfigured: "未配置",
  error: "失败",
}

function useOptions() {
  return { client: useAuthClient().client, throwOnError: true as const }
}

function ProbeDetails({ result }: { result: KbProbeResult }) {
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Chip dot={result.ok ? "emerald" : "rose"}>{result.ok ? "连接成功" : "连接失败"}</Chip>
        <span>{result.detail}</span>
        <span className="font-mono tabular-nums">{result.latency_ms} ms</span>
        {result.status_code !== null && <Chip mono>HTTP {result.status_code}</Chip>}
        {Object.entries(result.channel_status).map(([channel, status]) => (
          <Chip key={channel} dot={status === "ok" ? "emerald" : "muted"}>
            {channels[channel] ?? channel} {channelStates[status] ?? status}
          </Chip>
        ))}
      </div>
      <dl className="grid gap-1 text-[12px] leading-[18px] text-muted-foreground">
        <div className="flex flex-wrap gap-x-2">
          <dt>X-Caller-Trace</dt>
          <dd className="font-mono break-all">{result.caller_trace}</dd>
        </div>
        <div className="flex flex-wrap gap-x-2">
          <dt>Trace ID</dt>
          <dd className="font-mono break-all">{result.trace_id}</dd>
        </div>
      </dl>
    </div>
  )
}

function ConnectionStatus({ connection }: { connection: KbConnectionView }) {
  return (
    <section aria-label="当前连接">
      <ListGroupHeader>当前连接</ListGroupHeader>
      <ListRow className="flex-wrap gap-2">
        <StatusRing state={connection.enabled && connection.has_api_key ? "done" : "blocked"} />
        <Chip>{sources[connection.source]}</Chip>
        <Chip dot={connection.enabled ? "emerald" : "muted"}>
          {connection.enabled ? "启用" : "停用"}
        </Chip>
        <Chip mono>{connection.key_prefix ?? "未配置密钥"}</Chip>
        <span className="font-mono tabular-nums">{connection.timeout_seconds} s</span>
        <span className="font-mono break-all text-muted-foreground">{connection.base_url}</span>
      </ListRow>
      <ListRow className="flex-wrap gap-2">
        <span className="font-medium">最近探活</span>
        {connection.last_tested_at ? (
          <>
            <Chip dot={connection.last_test_ok ? "emerald" : "rose"}>
              {connection.last_test_ok ? "成功" : "失败"}
            </Chip>
            <time dateTime={connection.last_tested_at}>
              {new Date(connection.last_tested_at).toLocaleString()}
            </time>
            <span className="font-mono tabular-nums">{connection.last_test_latency_ms} ms</span>
            <span className="text-muted-foreground">{connection.last_test_detail}</span>
          </>
        ) : (
          <span className="text-muted-foreground">当前配置暂无探活记录</span>
        )}
      </ListRow>
    </section>
  )
}

function ConnectionEditor({ connection }: { connection: KbConnectionView }) {
  const options = useOptions()
  const cache = useQueryClient()
  const action = useAction()
  const form = useRef<HTMLFormElement>(null)
  const [enabled, setEnabled] = useState(connection.enabled)
  const [defaults, setDefaults] = useState({
    revision: 0,
    baseUrl: connection.base_url,
    timeoutSeconds: connection.timeout_seconds,
  })
  const [result, setResult] = useState<KbProbeResult>()
  const [confirm, setConfirm] = useState(false)
  const [probing, setProbing] = useState(false)

  function reset(current = connection) {
    setDefaults((previous) => ({
      revision: previous.revision + 1,
      baseUrl: current.base_url,
      timeoutSeconds: current.timeout_seconds,
    }))
    setEnabled(current.enabled)
    setResult(undefined)
    action.reset()
  }

  function fields() {
    const values = new FormData(form.current ?? undefined)
    return {
      base_url: String(values.get("base_url") ?? "").trim(),
      api_key: String(values.get("api_key") ?? "").trim() || undefined,
      enabled,
      timeout_seconds: Number(values.get("timeout_seconds")),
    }
  }

  return (
    <section aria-label="连接设置">
      <ListGroupHeader>连接设置</ListGroupHeader>
      <form
        key={defaults.revision}
        ref={form}
        className="grid max-w-2xl gap-3 px-4 py-4"
        onSubmit={(event) => {
          event.preventDefault()
          const body = fields()
          void action.run(async () => {
            const { data } = await saveKbConnection({ ...options, body })
            cache.setQueryData(queryKey, data)
            reset(data)
          })
        }}
      >
        <Field label="KB Open API Base URL">
          <Input
            name="base_url"
            type="url"
            required
            maxLength={2048}
            defaultValue={defaults.baseUrl ?? ""}
            placeholder="https://kb.example.com"
            disabled={action.busy}
          />
        </Field>
        <Field label="KB 服务密钥">
          <Input
            name="api_key"
            type="password"
            autoComplete="new-password"
            maxLength={512}
            placeholder="kb_live_…"
            disabled={action.busy}
          />
        </Field>
        <p className="text-[12px] leading-[18px] text-muted-foreground">
          {connection.source === "database"
            ? "输入新签发的服务密钥可更新凭证。留空时保留已保存的密钥。"
            : "请输入在知识库系统签发的服务密钥，作为管理中心配置的凭证。"}
        </p>
        <div className="flex flex-wrap items-end gap-4">
          <Field label="超时（秒）">
            <Input
              name="timeout_seconds"
              className="w-28 font-mono"
              type="number"
              min={1}
              max={120}
              required
              defaultValue={defaults.timeoutSeconds}
              disabled={action.busy}
            />
          </Field>
          <label className="inline-flex h-9 items-center gap-2 text-[13px] font-medium">
            <Switch checked={enabled} onCheckedChange={setEnabled} disabled={action.busy} />
            启用连接
          </label>
        </div>
        <Feedback error={action.error} />
        <div className="flex flex-wrap gap-2">
          <Action type="submit" variant="default" disabled={action.busy}>
            保存配置
          </Action>
          <Action
            type="button"
            disabled={action.busy}
            onClick={() => {
              const { base_url, api_key } = fields()
              void action.run(async () => {
                setProbing(true)
                setResult(undefined)
                try {
                  const { data } = await testKbConnection({
                    ...options,
                    body: {
                      base_url: base_url !== (connection.base_url ?? "") ? base_url : undefined,
                      api_key,
                    },
                  })
                  setResult(data)
                  await cache.invalidateQueries({ queryKey })
                } finally {
                  setProbing(false)
                }
              })
            }}
          >
            {probing ? "测试中…" : "测试连接"}
          </Action>
          <Action type="button" disabled={action.busy} onClick={() => reset()}>
            重置表单
          </Action>
          {connection.source === "database" && (
            <Action
              type="button"
              variant="destructive"
              disabled={action.busy}
              onClick={() => {
                action.reset()
                setConfirm(true)
              }}
            >
              清除配置
            </Action>
          )}
        </div>
        <div aria-live="polite">{result && <ProbeDetails result={result} />}</div>
      </form>
      {confirm && (
        <Modal
          title="清除知识库连接配置"
          description="清除管理中心保存的地址和密钥。系统会读取环境变量中的连接配置。"
          close={() => {
            if (!action.busy) setConfirm(false)
          }}
        >
          <Feedback error={action.error} />
          <div className="flex justify-end gap-2">
            <Action disabled={action.busy} onClick={() => setConfirm(false)}>
              取消
            </Action>
            <Action
              variant="destructive"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await deleteKbConnection(options)
                  const { data } = await getKbConnection(options)
                  cache.setQueryData(queryKey, data)
                  reset(data)
                  setConfirm(false)
                })
              }
            >
              确认清除
            </Action>
          </div>
        </Modal>
      )}
    </section>
  )
}

export default function KbConnectionPage() {
  const { store } = useAuthClient()
  const writable = store((state) => state.user?.sys_role === "sys_admin")
  const options = useOptions()
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => (await getKbConnection({ ...options, signal })).data,
  })
  const connection = query.data

  return (
    <>
      <TopbarContent actions={writable ? undefined : <Chip dot="muted">只读</Chip>} />
      <QueryStatus
        pending={query.isPending}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
      {connection && (
        <>
          <ConnectionStatus connection={connection} />
          {writable && <ConnectionEditor connection={connection} />}
          <section aria-label="探活历史">
            <ListGroupHeader>探活历史</ListGroupHeader>
            <QueryStatus
              pending={false}
              error={null}
              empty={!connection.probe_history.length}
              emptyMessage="暂无探活记录"
            />
            {connection.probe_history.map((probe) => (
              <ListRow key={probe.id} className="flex-wrap gap-3 py-2">
                <time dateTime={probe.tested_at}>{new Date(probe.tested_at).toLocaleString()}</time>
                {probe.temporary && <Chip>临时测试</Chip>}
                <ProbeDetails result={probe} />
              </ListRow>
            ))}
          </section>
        </>
      )}
    </>
  )
}
