import { useState } from "react"
import { zChannelName } from "@workspace/api-client/kb/zod"
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import { Action, Field } from "@workspace/ui/workbench/common"
import { numeric } from "../lib/kb-api"

export const channelNames = { keyword: "PGroonga", vector: "pgvector", graph: "Apache AGE" }

export function ChannelToggles() {
  const [channels, setChannels] = useState(zChannelName.options)
  return (
    <fieldset className="flex flex-wrap gap-1.5">
      <legend className="mb-1.5 text-[13px] leading-[20px] font-medium text-[var(--fg-secondary)]">
        检索通道
      </legend>
      {zChannelName.options.map((channel) => {
        const active = channels.includes(channel)
        return (
          <span key={channel}>
            {active && <input type="hidden" name="channels" value={channel} />}
            <Action
              variant={active ? "outline" : "ghost"}
              className="aria-pressed:text-primary"
              aria-pressed={active}
              disabled={active && channels.length === 1}
              onClick={() =>
                setChannels(
                  zChannelName.options.filter((item) =>
                    item === channel ? !active : channels.includes(item),
                  ),
                )
              }
            >
              {channelNames[channel]}
            </Action>
          </span>
        )
      })}
    </fieldset>
  )
}

export function ToggleField({
  label,
  name,
  defaultChecked,
}: {
  label: string
  name: string
  defaultChecked?: boolean
}) {
  return (
    <label className="inline-flex w-fit items-center gap-2 text-[13px] leading-[20px] font-medium text-[var(--fg-secondary)]">
      <Switch aria-label={label} name={name} defaultChecked={defaultChecked} />
      {label}
    </label>
  )
}

export function TopK({ initial, max }: { initial: number; max: number }) {
  return (
    <Field label="Top K">
      <Input
        className={`w-20 ${numeric}`}
        name="top_k"
        type="number"
        min={1}
        max={max}
        defaultValue={initial}
        required
      />
    </Field>
  )
}
