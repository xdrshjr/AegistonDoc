import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import * as kb from "@workspace/api-client/kb"
import * as collab from "@workspace/api-client/collab"
import { zProvider, zKbSlotType } from "@workspace/api-client/kb/zod"
import { Button } from "../components/button"
import { Input } from "../components/input"
import { Switch } from "../components/switch"
import { Icons, IconSlot, StatusRing, LoadBars } from "../components/icons"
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
  QueryStatus,
  Segments,
  Select,
  useAction,
  useDomain,
} from "./common"
import { Logs } from "./logs"

type Slot = kb.SlotViewKbSlotType
const globalSlotKey = "global"
const kbSlotPresets: Record<string, kb.KbSlotType> = {
  embedding: "embedding",
  reranker: "rerank",
  kg_extract: "chat",
  vision_vl: "vl",
}

function Toggle({
  label,
  value,
  change,
  disabled,
}: {
  label: string
  value: boolean
  change: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between text-[13px] leading-[20px]">
      {label}
      <Switch
        aria-label={label}
        checked={value}
        onCheckedChange={change}
        disabled={disabled}
        className="data-disabled:opacity-50"
      />
    </div>
  )
}

function SlotDialog({
  slot,
  defaultKey,
  close,
}: {
  slot?: Slot
  defaultKey: string
  close: () => void
}) {
  const { domain, options } = useDomain(),
    cache = useQueryClient(),
    action = useAction(),
    [key, setKey] = useState(slot?.slot_key ?? defaultKey),
    [type, setType] = useState<kb.KbSlotType>(slot?.slot_type ?? "chat"),
    [provider, setProvider] = useState(slot?.provider ?? "openai_compatible"),
    [enabled, enable] = useState(slot?.enabled ?? true),
    [thinking, think] = useState(slot?.extra_config?.enable_thinking === true),
    [sendDimensions, setSendDimensions] = useState(slot?.extra_config?.send_dimensions !== false),
    [locked, lock] = useState(slot?.extra_config?.locked === true)
  const protectedSlot = slot?.slot_type === "embedding" && slot.extra_config?.locked === true

  function changeType(nextType: kb.KbSlotType) {
    setType(nextType)
    if (!slot && type !== "embedding" && nextType === "embedding") lock(true)
  }

  return (
    <Modal
      title={slot ? "编辑槽位" : "新增槽位"}
      description={
        domain === "collab"
          ? "协作 Agent 共用一个全局模型。启用的配置中，最近更新的一条生效。"
          : "配置模型路由槽位的供应商、并发上限与超时参数。"
      }
      close={() => {
        if (!action.busy) close()
      }}
    >
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          void action.run(async () => {
            const extra = { ...slot?.extra_config }
            if (type === "chat") extra.enable_thinking = thinking
            if (type === "embedding") {
              extra.dimensions = domain === "kb" ? 1024 : Number(f.get("dimensions"))
              extra.batch_size = Number(f.get("batch_size"))
              extra.send_dimensions = sendDimensions
              extra.locked = locked
            } else {
              delete extra.dimensions
              delete extra.batch_size
              delete extra.send_dimensions
              delete extra.locked
            }
            const apiKey = String(f.get("api_key") ?? ""),
              body = {
                provider,
                model_name: String(f.get("model_name")),
                base_url: String(f.get("base_url")),
                ...(apiKey ? { api_key: apiKey } : {}),
                max_concurrency: Number(f.get("max_concurrency")),
                timeout_seconds: Number(f.get("timeout_seconds")),
                enabled,
                extra_config: extra,
              },
              path = { slot_key: key }
            if (domain === "collab")
              await collab.putModelSlot({
                ...options,
                path,
                body: { ...body, slot_type: type === "vl" ? "vl" : "chat" },
              })
            else await kb.putModelSlot({ ...options, path, body: { ...body, slot_type: type } })
            await cache.cancelQueries({ queryKey: ["slots"] })
            await cache.invalidateQueries({ queryKey: ["slots"] })
            close()
          })
        }}
      >
        <Field label="槽位标识 (slot_key)">
          <Input
            className="font-mono"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            required
            maxLength={64}
            readOnly={!!slot}
          />
        </Field>
        {domain === "kb" && type === "embedding" && key.trim() && key.trim() !== "embedding" && (
          <p className="rounded-[6px] bg-status-warning-bg px-3 py-2 text-[13px] text-status-warning">
            知识库解析与检索固定读取 <code>slot_key = embedding</code> 槽位，其他标识不会自动生效。
          </p>
        )}
        {domain === "kb" && !slot && (
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(kbSlotPresets).map(([k, t]) => (
              <Action
                key={k}
                variant="surface"
                onClick={() => {
                  setKey(k)
                  changeType(t)
                }}
              >
                {k}
              </Action>
            ))}
          </div>
        )}
        <div className={domain === "kb" ? "grid grid-cols-2 gap-3" : undefined}>
          {domain === "kb" && (
            <Field label="槽位类型">
              <Select
                disabled={slot?.slot_type === "embedding"}
                value={type}
                onChange={(e) => changeType(zKbSlotType.parse(e.target.value))}
              >
                <Choices items={zKbSlotType.options} />
              </Select>
            </Field>
          )}
          <Field label="供应商">
            <Select
              name="provider"
              value={provider}
              disabled={protectedSlot}
              onChange={(e) => setProvider(zProvider.parse(e.target.value))}
            >
              <Choices items={zProvider.options} />
            </Select>
          </Field>
        </div>
        <Field label="模型名称">
          <Input
            name="model_name"
            required
            maxLength={128}
            defaultValue={slot?.model_name}
            readOnly={protectedSlot}
          />
        </Field>
        <Field label="服务地址 (base_url)">
          <Input
            name="base_url"
            maxLength={512}
            defaultValue={slot?.base_url}
            readOnly={protectedSlot}
            placeholder={
              provider === "dashscope"
                ? "留空使用默认 https://dashscope.aliyuncs.com/compatible-mode/v1"
                : "例如 http://127.0.0.1:8000/v1（需包含 /v1）"
            }
          />
        </Field>
        <Field label={slot ? "API 密钥（留空保留原密钥）" : "API 密钥（可选）"}>
          <Input name="api_key" type="password" autoComplete="new-password" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="并发上限">
            <Input
              required
              type="number"
              min={1}
              name="max_concurrency"
              className="font-mono tabular-nums"
              defaultValue={slot?.max_concurrency ?? 8}
            />
          </Field>
          <Field label="超时（秒）">
            <Input
              type="number"
              required
              min={1}
              name="timeout_seconds"
              className="font-mono tabular-nums"
              defaultValue={slot?.timeout_seconds ?? 120}
            />
          </Field>
        </div>
        <Toggle label="启用槽位" value={enabled} change={enable} />
        {type === "chat" && (
          <Toggle label="启用思考 (enable_thinking)" value={thinking} change={think} />
        )}
        {type === "embedding" && (
          <>
            <Field label="向量维度">
              <Input
                required
                type="number"
                min={1}
                name="dimensions"
                className="font-mono tabular-nums"
                readOnly={domain === "kb" || protectedSlot}
                defaultValue={
                  domain === "kb" ? 1024 : Number(slot?.extra_config?.dimensions ?? 1024)
                }
              />
            </Field>
            {domain === "kb" && (
              <p className="text-[12px] leading-[18px] text-muted-foreground">
                知识库切片向量列固定为 1024 维（<code>vector(1024)</code>
                ），所有入库与检索向量必须为 1024 维。
              </p>
            )}
            <Field label="单批文本数">
              <Input
                required
                type="number"
                min={1}
                max={256}
                step={1}
                name="batch_size"
                className="font-mono tabular-nums"
                defaultValue={Number(slot?.extra_config?.batch_size ?? 10)}
              />
            </Field>
            <p className="text-[12px] leading-[18px] text-muted-foreground">
              单次 Embedding 请求最多携带的切片条数（百炼 <code>text-embedding-v4</code> 上限
              10）；与上方「并发上限」（同时进行的 HTTP 请求数）相互独立。
            </p>
            <Toggle
              label="请求体透传 dimensions 参数"
              value={sendDimensions}
              change={setSendDimensions}
              disabled={protectedSlot}
            />
            <p className="text-[12px] leading-[18px] text-muted-foreground">
              百炼 <code>text-embedding-v4</code> 等支持降维的模型需开启；部分原生 1024
              维本地模型可关闭。
            </p>
            <Toggle label="锁死向量空间防误改" value={locked} change={lock} />
            <p className="text-[12px] leading-[18px] text-muted-foreground">
              修改供应商、服务地址、模型名称、维度透传配置或删除槽位前，须先关闭向量锁并保存。
            </p>
          </>
        )}
        <Feedback error={action.error} />
        <Button type="submit" disabled={action.busy}>
          保存槽位
        </Button>
      </form>
    </Modal>
  )
}

function Slots({
  writable,
  editing,
  edit,
  close,
}: {
  writable: boolean
  editing: Slot | "new" | null
  edit: (s: Slot) => void
  close: () => void
}) {
  const { domain, options, sdk } = useDomain(),
    cache = useQueryClient(),
    action = useAction(),
    [probing, setProbing] = useState<Record<string, boolean>>({}),
    [probes, setProbes] = useState<
      Record<string, { result: kb.ProbeResultKbSlotType } | { error: unknown }>
    >({}),
    [removing, remove] = useState<Slot | null>(null)
  const slots = useQuery({
    queryKey: ["slots", domain],
    queryFn: async () => (await sdk.listModelSlots(options)).data,
  })
  const embeddingSpace = useQuery({
    queryKey: ["kb-embedding-space"],
    enabled: domain === "kb",
    retry: false,
    queryFn: async () => (await kb.getKbEmbeddingSpace(options)).data ?? null,
  })
  const modelCounts = Object.entries(embeddingSpace.data?.embedding_model_counts ?? {})
  const embeddedChunkCount = modelCounts.reduce((total, [, count]) => total + count, 0)
  const largestCapacity = Math.max(1, ...(slots.data ?? []).map((s) => s.max_concurrency ?? 8))
  const defaultKey =
    domain === "collab" && slots.data && !slots.data.some((s) => s.slot_key === globalSlotKey)
      ? globalSlotKey
      : ""

  async function probeSlot(slotKey: string) {
    setProbing((prev) => ({ ...prev, [slotKey]: true }))
    try {
      const { data } = await sdk.testModelSlot({ ...options, body: { slot_key: slotKey } })
      setProbes((prev) => ({ ...prev, [slotKey]: { result: data } }))
    } catch (error) {
      setProbes((prev) => ({ ...prev, [slotKey]: { error } }))
    } finally {
      setProbing((prev) => ({ ...prev, [slotKey]: false }))
    }
  }

  return (
    <>
      <ListGroupHeader>
        <IconSlot>
          <Icons.Cpu />
        </IconSlot>
        {domain === "collab" ? "全局模型配置" : "模型路由槽位"}{" "}
        <span className="font-mono tabular-nums">{slots.data?.length}</span>
      </ListGroupHeader>
      {domain === "collab" && (
        <p className="border-b border-[var(--line-subtle)] px-4 py-2 text-[13px] text-muted-foreground">
          协作 Agent 使用最近更新的已启用模型。配置一个模型即可全局生效。
        </p>
      )}
      {domain === "kb" && embeddedChunkCount > 0 && (
        <p className="border-b border-[var(--line-subtle)] px-4 py-2 text-[13px] text-muted-foreground">
          已有向量切片 {embeddedChunkCount} 条 ·{" "}
          {modelCounts.map(([model]) => model || "未记录模型").join("、")}
        </p>
      )}
      <Feedback error={action.error} />
      <QueryStatus
        pending={slots.isPending}
        error={slots.error}
        empty={slots.data?.length === 0}
        onRetry={() => void slots.refetch()}
      />
      {slots.data?.map((s) => {
        const probe = probes[s.slot_key],
          locked = s.slot_type === "embedding" && s.extra_config?.locked === true,
          concurrency = s.max_concurrency ?? 8
        return (
          <ListRow key={s.slot_key} className="min-h-[42px] flex-wrap gap-3">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <StatusRing state={(s.enabled ?? true) ? "done" : "blocked"} />
              <span className="font-mono font-medium">{s.slot_key}</span>
              <span className="text-muted-foreground">{s.model_name}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Chip mono>{s.provider}</Chip>
              {s.base_url && (
                <Chip mono title={s.base_url}>
                  <span className="max-w-40 truncate">{s.base_url}</span>
                </Chip>
              )}
              <Chip mono>{s.slot_type}</Chip>
              <Chip dot={s.has_api_key ? "emerald" : "muted"}>
                {s.has_api_key ? "已配置密钥" : "免密或本地"}
              </Chip>
              {s.slot_type === "chat" && (
                <Chip dot={s.extra_config?.enable_thinking ? "accent" : "muted"}>
                  {s.extra_config?.enable_thinking ? "思考已启用" : "思考已关闭"}
                </Chip>
              )}
              {s.slot_type === "embedding" && (
                <>
                  <Chip mono>{String(s.extra_config?.dimensions ?? "—")} 维</Chip>
                  <Chip mono>批大小 {String(s.extra_config?.batch_size ?? 10)}</Chip>
                  {s.extra_config?.send_dimensions === false && <Chip>不透传维度</Chip>}
                  {locked && (
                    <Chip dot="amber">
                      <Icons.Lock />
                      向量空间已锁死
                    </Chip>
                  )}
                </>
              )}
              <span className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-[18px] tabular-nums">
                <LoadBars
                  used={concurrency}
                  max={largestCapacity}
                  label={
                    concurrency >= largestCapacity
                      ? `并发上限 ${concurrency}（满档）`
                      : `并发上限 ${concurrency}`
                  }
                />
                <span>并发上限 {concurrency}</span>
              </span>
              <Chip dot={(s.enabled ?? true) ? "emerald" : "muted"}>
                {(s.enabled ?? true) ? "启用" : "停用"}
              </Chip>
              {probe && "result" in probe && (
                <Chip mono dot={probe.result.ok ? "emerald" : "rose"}>
                  {probe.result.latency_ms} ms · {probe.result.detail}
                </Chip>
              )}
              {probe && "error" in probe && <Feedback error={probe.error} />}
              {writable && (
                <div className="flex items-center gap-1">
                  <Action disabled={probing[s.slot_key]} onClick={() => void probeSlot(s.slot_key)}>
                    {probing[s.slot_key] ? "探活中…" : "探活"}
                  </Action>
                  <Action onClick={() => edit(s)}>编辑</Action>
                  <span title={locked ? "请先解锁并保存" : undefined}>
                    <Action
                      disabled={locked}
                      onClick={() => {
                        action.reset()
                        remove(s)
                      }}
                    >
                      删除
                    </Action>
                  </span>
                </div>
              )}
            </div>
          </ListRow>
        )
      })}
      {editing && writable && (
        <SlotDialog
          slot={editing === "new" ? undefined : editing}
          defaultKey={defaultKey}
          close={close}
        />
      )}
      {removing && writable && (
        <Modal
          title="删除槽位"
          description={
            domain === "collab"
              ? "此操作将永久移除该模型配置与密钥。协作 Agent 会从其余已启用的模型中选取最近更新的一条。"
              : "此操作不可撤销。删除后该槽位配置与密钥将被永久移除，相关调用无法继续路由。"
          }
          close={() => {
            if (!action.busy) remove(null)
          }}
        >
          <p>
            确认删除 <code className="font-mono text-[13px]">{removing.slot_key}</code>？
          </p>
          <Feedback error={action.error} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={action.busy}
              onClick={() => remove(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await sdk.deleteModelSlot({ ...options, path: { slot_key: removing.slot_key } })
                  await cache.cancelQueries({ queryKey: ["slots"] })
                  await cache.invalidateQueries({ queryKey: ["slots"] })
                  remove(null)
                })
              }
            >
              确认删除
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}

const tabs = ["模型槽位", "审计日志", "异常日志"]

export function ModelsPage() {
  const { store } = useDomain(),
    role = store((s) => s.user?.sys_role),
    writable = role === "sys_admin" || role === "kb_admin",
    [tab, setTab] = useState(tabs[0]!),
    [editing, edit] = useState<Slot | "new" | null>(null)
  return (
    <>
      <TopbarContent
        actions={
          !writable ? (
            <Chip dot="muted" mono>
              只读
            </Chip>
          ) : (
            tab === tabs[0] && (
              <Button size="sm" onClick={() => edit("new")}>
                <IconSlot>
                  <Icons.Plus />
                </IconSlot>
                新增槽位
              </Button>
            )
          )
        }
      />
      <Segments items={tabs} value={tab} change={setTab} variant="topbar">
        <TabsContent value={tabs[0]} className="mt-0 focus-visible:ring-inset">
          <Slots writable={writable} editing={editing} edit={edit} close={() => edit(null)} />
        </TabsContent>
        <TabsContent value={tabs[1]} className="mt-0 focus-visible:ring-inset">
          <Logs audit />
        </TabsContent>
        <TabsContent value={tabs[2]} className="mt-0 focus-visible:ring-inset">
          <Logs audit={false} />
        </TabsContent>
      </Segments>
    </>
  )
}
