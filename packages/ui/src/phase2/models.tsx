import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import * as kb from "@workspace/api-client/kb"
import * as collab from "@workspace/api-client/collab"
import { zProvider, zKbSlotType } from "@workspace/api-client/kb/zod"
import { Button } from "../components/button"
import { Input } from "../components/input"
import { Switch } from "../components/switch"
import { Icons, IconSlot, StatusRing, LoadBars } from "../components/icons"
import { SubToolbar } from "../components/sidebar"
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

function Toggle({
  label,
  value,
  change,
}: {
  label: string
  value: boolean
  change: (v: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between text-[13px] leading-[20px]">
      {label}
      <Switch aria-label={label} checked={value} onCheckedChange={change} />
    </div>
  )
}

function SlotDialog({ slot, close }: { slot?: Slot; close: () => void }) {
  const { domain, options } = useDomain(),
    cache = useQueryClient(),
    action = useAction(),
    [key, setKey] = useState(slot?.slot_key ?? ""),
    [type, setType] = useState<kb.KbSlotType>(slot?.slot_type ?? "chat"),
    [enabled, enable] = useState(slot?.enabled ?? true),
    [thinking, think] = useState(slot?.extra_config?.enable_thinking === true),
    [locked, lock] = useState(slot?.extra_config?.locked === true)
  const protectedSlot = slot?.slot_type === "embedding" && slot.extra_config?.locked === true
  const presets: Record<string, kb.KbSlotType> =
    domain === "collab"
      ? { agent_main: "chat", agent_reviewer: "chat", chat_fast: "chat" }
      : { embedding: "embedding", reranker: "rerank", kg_extract: "chat", vision_vl: "vl" }
  return (
    <Modal
      title={slot ? "编辑槽位" : "新增槽位"}
      description="配置模型路由槽位的供应商、并发上限与超时参数。"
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
              extra.dimensions = Number(f.get("dimensions"))
              extra.locked = locked
            }
            const apiKey = String(f.get("api_key") ?? ""),
              body = {
                provider: zProvider.parse(f.get("provider")),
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
              await collab.putModelSlot({ ...options, path, body: { ...body, slot_type: "chat" } })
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
        {!slot && (
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(presets).map(([k, t]) => (
              <Action
                key={k}
                variant="surface"
                onClick={() => {
                  setKey(k)
                  setType(t)
                }}
              >
                {k}
              </Action>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="槽位类型">
            <Select
              disabled={domain === "collab" || protectedSlot}
              value={type}
              onChange={(e) => setType(zKbSlotType.parse(e.target.value))}
            >
              <Choices items={domain === "kb" ? zKbSlotType.options : ["chat"]} />
            </Select>
          </Field>
          <Field label="供应商">
            <Select name="provider" defaultValue={slot?.provider ?? "openai_compatible"}>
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
          <Input name="base_url" maxLength={512} defaultValue={slot?.base_url} />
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
                readOnly={protectedSlot}
                defaultValue={Number(slot?.extra_config?.dimensions ?? 1024)}
              />
            </Field>
            <Toggle label="锁死向量空间防误改" value={locked} change={lock} />
            <p className="text-[12px] leading-[18px] text-muted-foreground">
              修改模型名称、维度或删除槽位前，须先关闭向量锁并保存。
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
    [probes, setProbes] = useState<Record<string, kb.ProbeResultKbSlotType>>({}),
    [removing, remove] = useState<Slot | null>(null)
  const slots = useQuery({
    queryKey: ["slots", domain],
    queryFn: async () => (await sdk.listModelSlots(options)).data,
  })
  const largestCapacity = Math.max(1, ...(slots.data ?? []).map((s) => s.max_concurrency ?? 8))
  return (
    <>
      <ListGroupHeader>
        <IconSlot>
          <Icons.Cpu />
        </IconSlot>
        模型路由槽位 <span className="font-mono tabular-nums">{slots.data?.length}</span>
      </ListGroupHeader>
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
              {probe && (
                <Chip mono dot={probe.ok ? "emerald" : "rose"}>
                  {probe.latency_ms} ms · {probe.detail}
                </Chip>
              )}
              {writable && (
                <div className="flex items-center gap-1">
                  <Action
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        const { data } = await sdk.testModelSlot({
                          ...options,
                          body: { slot_key: s.slot_key },
                        })
                        setProbes((prev) => ({ ...prev, [s.slot_key]: data }))
                      })
                    }
                  >
                    探活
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
        <SlotDialog slot={editing === "new" ? undefined : editing} close={close} />
      )}
      {removing && writable && (
        <Modal
          title="删除槽位"
          description="此操作不可撤销。删除后该槽位配置与密钥将被永久移除，相关调用无法继续路由。"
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

const tabs = ["ModelHub 槽位", "操作与计量审计", "异常堆栈 (PGroonga)"]

export function ModelsPage() {
  const { store } = useDomain(),
    role = store((s) => s.user?.sys_role),
    writable = role === "sys_admin" || role === "kb_admin",
    [tab, setTab] = useState(tabs[0]!),
    [editing, edit] = useState<Slot | "new" | null>(null)
  return (
    <>
      <SubToolbar>
        <Segments items={tabs} value={tab} change={setTab} />
        {!writable ? (
          <Chip dot="muted" mono>
            auditor 只读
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
        )}
      </SubToolbar>
      {tab === tabs[0] ? (
        <Slots writable={writable} editing={editing} edit={edit} close={() => edit(null)} />
      ) : (
        <Logs key={tab} audit={tab === tabs[1]} />
      )}
    </>
  )
}
