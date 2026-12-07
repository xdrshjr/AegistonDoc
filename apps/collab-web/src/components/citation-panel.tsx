import { useMemo, useState } from "react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import { Action, Feedback, Field, Select, useAction } from "@workspace/ui/workbench/common"
import {
  citationFromFields,
  citationStyles,
  citationTypes,
  formatCitations,
  parseBibTeX,
  type CitationFields,
  type CitationRecord,
  type CitationStyle,
} from "../lib/citations"

const fields = [
  ["authors", "作者", "用分号分隔多位作者，如 张三；Smith, Jane"],
  ["title", "题名"],
  ["venue", "期刊或会议"],
  ["year", "年份"],
  ["volume", "卷"],
  ["issue", "期"],
  ["pages", "页码"],
  ["doi", "DOI"],
  ["publisher", "出版社"],
  ["place", "出版地"],
] as const

export default function CitationPanel({
  entries,
  add,
  remove,
  insert,
  writable,
  canInsert,
}: {
  entries: CitationRecord[]
  add: (items: CitationRecord[]) => void
  remove: (id: string) => void
  insert: (lines: string[], bibliography: boolean) => void
  writable: boolean
  canInsert: boolean
}) {
  const [style, setStyle] = useState<CitationStyle>("gb-t-7714-2015")
  const [source, setSource] = useState<"bibtex" | "fields">("bibtex")
  const [bibtex, setBibtex] = useState("")
  const [notice, setNotice] = useState("")
  const task = useAction()
  const preview = useMemo(() => {
    try {
      return { entries: formatCitations(entries, style), error: null }
    } catch (error) {
      return { entries: [], error }
    }
  }, [entries, style])
  const ready = preview.entries.length > 0

  function act(work: () => void | Promise<void>, message: string) {
    setNotice("")
    void task.run(async () => {
      await work()
      setNotice(message)
    })
  }

  return (
    <section aria-label="引文管理" className="min-h-0 flex-1 space-y-4 overflow-auto p-3">
      <Field label="引文样式">
        <Select value={style} onChange={(event) => setStyle(event.target.value as CitationStyle)}>
          {Object.entries(citationStyles).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
      <Feedback error={task.error || preview.error} />
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {ready && (
        <>
          <div className="flex flex-wrap gap-2">
            <Action
              disabled={task.busy}
              onClick={() =>
                act(
                  () =>
                    navigator.clipboard.writeText(
                      preview.entries.map((item) => item.reference).join("\n"),
                    ),
                  "已复制参考文献",
                )
              }
            >
              复制参考文献
            </Action>
            {writable && (
              <Action
                disabled={!canInsert || task.busy}
                onClick={() =>
                  act(
                    () =>
                      insert(
                        preview.entries.map((item) => item.reference),
                        true,
                      ),
                    "已插入参考文献修订",
                  )
                }
              >
                插入参考文献
              </Action>
            )}
          </div>
          <ul aria-label="参考文献预览" className="space-y-2">
            {preview.entries.map((item) => (
              <li key={item.id} className="space-y-1 border-b border-[var(--line-subtle)] pb-2">
                <p className="break-words">{item.reference}</p>
                <div className="flex flex-wrap gap-1">
                  <Action
                    disabled={task.busy}
                    onClick={() =>
                      act(() => navigator.clipboard.writeText(item.inline), "已复制文中编号")
                    }
                  >
                    复制 {item.inline}
                  </Action>
                  {writable && (
                    <Action
                      disabled={!canInsert || task.busy}
                      onClick={() => act(() => insert([item.inline], false), "已插入文中编号修订")}
                    >
                      插入 {item.inline}
                    </Action>
                  )}
                  <Action aria-label={"移除 " + item.title} onClick={() => remove(item.id)}>
                    移除
                  </Action>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {writable && ready && !canInsert && (
        <p className="text-xs text-muted-foreground">获得当前 DOCX 的编辑锁后可插入引文。</p>
      )}
      <Field label="引文来源">
        <Select
          value={source}
          onChange={(event) => setSource(event.target.value === "fields" ? "fields" : "bibtex")}
        >
          <option value="bibtex">BibTeX</option>
          <option value="fields">手动录入</option>
        </Select>
      </Field>
      {source === "bibtex" ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            act(() => {
              add(parseBibTeX(bibtex))
              setBibtex("")
            }, "已导入 BibTeX")
          }}
        >
          <Field label="BibTeX 条目">
            <Textarea
              rows={5}
              value={bibtex}
              maxLength={100000}
              onChange={(event) => setBibtex(event.target.value)}
            />
          </Field>
          <Button size="sm" type="submit" disabled={!bibtex.trim() || task.busy}>
            导入 BibTeX
          </Button>
        </form>
      ) : (
        <form
          className="grid grid-cols-2 gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const form = event.currentTarget
            const values = Object.fromEntries(new FormData(form)) as CitationFields
            act(() => {
              add([citationFromFields(values)])
              form.reset()
            }, "已添加文献")
          }}
        >
          <div className="col-span-2">
            <Field label="文献类型">
              <Select name="type">
                {Object.entries(citationTypes).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {fields.map(([key, label, hint]) => (
            <div
              key={key}
              className={key === "authors" || key === "title" ? "col-span-2" : undefined}
            >
              <Field label={label}>
                <Input name={key} placeholder={hint} maxLength={500} required={key === "title"} />
              </Field>
            </div>
          ))}
          <Button
            size="sm"
            type="submit"
            disabled={task.busy}
            className="col-span-2 justify-self-start"
          >
            添加文献
          </Button>
        </form>
      )}
    </section>
  )
}
