import { useEffect, useRef, useState, type RefCallback } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "react-router"
import {
  askLibraryQuestion,
  retrieveLibrary,
  type LibraryDocType,
  type LibraryDocumentDetail,
  type LibraryDocumentInfo,
  type QaResult,
  type RetrieveResult,
} from "@workspace/api-client/collab"
import {
  getLibraryDocumentOptions,
  listLibraryDocumentChunksOptions,
  listLibraryDocumentsOptions,
} from "@workspace/api-client/collab/query"
import { zLibraryQuestionRequest, zLibraryRetrieveRequest } from "@workspace/api-client/collab/zod"
import { useAuthClient } from "@workspace/ui/auth"
import { Alert } from "@workspace/ui/components/alert"
import { Button } from "@workspace/ui/components/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@workspace/ui/components/dialog"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { ListGroupHeader, ListRow, MetricCell, MetricStrip } from "@workspace/ui/components/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Action,
  Chip,
  Feedback,
  Field,
  PageControls,
  QueryStatus,
  useAction,
} from "@workspace/ui/workbench/common"
import {
  DocumentType,
  LibraryDocumentCard,
  LibraryDocumentList,
  libraryDocTypes,
  titleButton,
  type OpenDocument,
} from "../components/library-card"
import {
  citationFromFields,
  citationStyles,
  formatBibTeX,
  formatCitations,
  type CitationFields,
  type CitationStyle,
} from "../lib/citations"
import "../workbench.css"

const tabs = ["文献目录", "知识检索", "溯源问答"]
const viewModeKey = "collab-library:view-mode"
type ViewMode = "grid" | "list"

function readViewMode(): ViewMode {
  try {
    if (localStorage.getItem(viewModeKey) === "list") return "list"
  } catch {
    // Storage may be disabled.
  }
  return "grid"
}

const typeItems = Object.entries(libraryDocTypes).map(([value, label]) => ({ value, label }))
const formatItems = Object.entries({ ...citationStyles, bibtex: "BibTeX" }).map(
  ([value, label]) => ({
    value,
    label,
  }),
)
const citationTypes: Partial<Record<string, CitationFields["type"]>> = {
  paper: "article-journal",
  book: "book",
  report: "report",
}
const contentTypes: Record<string, string> = {
  text: "正文",
  formula: "公式",
  table: "表格",
  figure: "图像",
}
type Format = CitationStyle | "bibtex"
type CopyStatus = { copied: true } | { copied: false; reason?: string | null }
const inspectorHeader =
  "sticky top-0 z-10 flex items-center justify-between border-b border-[var(--line-subtle)] bg-[var(--bg-panel)] px-4 py-1"

function useLibraryOptions() {
  return { client: useAuthClient().client, throwOnError: true as const }
}

function Degraded({ reason }: { reason?: string | null }) {
  const role = useAuthClient().store((state) => state.user?.sys_role)
  const reasonLabels: Record<string, string> = {
    "KB connection is not configured": "尚未配置知识库连接",
    "KB connection is disabled": "知识库连接已停用",
    "KB service key could not be decrypted": "无法读取知识库服务密钥",
    "KB request timed out": "连接知识库超时",
    "KB service is unavailable": "无法连接知识库服务",
    "KB response did not match its contract": "知识库响应格式异常",
  }
  return (
    <Alert className="m-4 flex flex-wrap items-center justify-between gap-2 border-[var(--status-warning)]">
      <p>
        <strong className="font-medium">知识库暂不可用</strong>
        <span className="ml-2 text-muted-foreground">
          {reason ? (reasonLabels[reason] ?? reason) : "服务已降级"}
        </span>
      </p>
      {(role === "sys_admin" || role === "auditor") && (
        <Link className="font-medium underline underline-offset-2" to="/admin/kb-connection">
          查看知识库连接
        </Link>
      )}
    </Alert>
  )
}

function LibrarySelect<T extends string>({
  label,
  value,
  onChange,
  items,
}: {
  label: string
  value: T
  onChange: (next: T) => void
  items: { value: string; label: string }[]
}) {
  return (
    <Select<T>
      items={items}
      value={value}
      onValueChange={(next) => next !== null && onChange(next)}
    >
      <SelectTrigger aria-label={label} className="w-fit min-w-28">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function TypeSelect({
  value,
  onChange,
}: {
  value: LibraryDocType | ""
  onChange: (next: LibraryDocType | "") => void
}) {
  return (
    <LibrarySelect
      label="文献类型"
      value={value}
      onChange={onChange}
      items={[{ value: "", label: "全部类型" }, ...typeItems]}
    />
  )
}

function Catalog({
  selected,
  viewMode,
  open,
  selectedTriggerRef,
}: {
  selected?: string
  viewMode: ViewMode
  open: OpenDocument
  selectedTriggerRef: RefCallback<HTMLButtonElement>
}) {
  const options = useLibraryOptions()
  const [draft, setDraft] = useState("")
  const [keyword, setKeyword] = useState("")
  const [type, setType] = useState<LibraryDocType | "">("")
  const [page, setPage] = useState(1)
  const list = useQuery(
    listLibraryDocumentsOptions({
      ...options,
      query: { q: keyword || undefined, doc_type: type || undefined, page, page_size: 20 },
    }),
  )
  const docs = list.isSuccess && !list.data.degraded ? (list.data.items ?? []) : []
  const DocumentItem = viewMode === "grid" ? LibraryDocumentCard : LibraryDocumentList
  const items = docs.map((doc) => (
    <DocumentItem
      key={doc.id}
      doc={doc}
      selected={selected === doc.id}
      onOpen={open}
      triggerRef={selected === doc.id ? selectedTriggerRef : undefined}
    />
  ))
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line-subtle)] px-4 py-2">
        <form
          className="flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            setKeyword(draft.trim())
            setPage(1)
          }}
        >
          <Input
            type="search"
            aria-label="文献关键词"
            placeholder="搜索题名或出版物"
            value={draft}
            maxLength={256}
            onChange={(event) => setDraft(event.target.value)}
            className="w-56 max-w-full"
          />
          <TypeSelect
            value={type}
            onChange={(next) => {
              setType(next)
              setPage(1)
            }}
          />
          <Action type="submit" variant="outline" size="sm">
            搜索
          </Action>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="刷新文献目录"
            disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            <Icons.Refresh />
          </Button>
        </form>
        <PageControls page={page} total={list.data?.total ?? 0} change={setPage} />
      </div>
      {list.data?.degraded && <Degraded reason={list.data.reason} />}
      <QueryStatus
        pending={list.isPending}
        error={list.error}
        onRetry={() => void list.refetch()}
        empty={list.isSuccess && !list.data.degraded && !docs.length}
        filtered={Boolean(keyword || type)}
        onResetFilters={() => {
          setDraft("")
          setKeyword("")
          setType("")
          setPage(1)
        }}
        emptyMessage={keyword || type ? "未找到匹配的文献" : "暂无已审核开放的文献"}
      />
      {viewMode === "grid" && docs.length > 0 ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-3 p-4">
          {items}
        </div>
      ) : (
        items
      )}
    </>
  )
}

function citationText(doc: LibraryDocumentInfo, format: Format) {
  const year = String(doc.published_year ?? "")
  const record = citationFromFields(
    {
      type: citationTypes[doc.doc_type] ?? "document",
      title: doc.title,
      authors: doc.authors?.join(";") ?? "",
      venue: doc.venue,
      year: /^[1-9]\d{3}$/.test(year) ? year : undefined,
      doi: doc.doi ?? undefined,
    },
    doc.id,
  )
  record.URL = safeSourceUrl(doc.source_url)
  return format === "bibtex"
    ? formatBibTeX([record])
    : formatCitations([record], format)[0].reference
}

function safeSourceUrl(value?: string): string | undefined {
  if (!value) return
  try {
    const { href, protocol } = new URL(value)
    return protocol === "https:" || protocol === "http:" ? href : undefined
  } catch {
    return
  }
}

function DocumentMetadata({ doc }: { doc: LibraryDocumentDetail }) {
  const [format, setFormat] = useState<Format>("gb-t-7714-2015")
  const [copied, setCopied] = useState(false)
  const copy = useAction()
  const source = safeSourceUrl(doc.source_url)
  const metrics = [
    { label: "页数", value: doc.page_count ?? 0 },
    { label: "切片数", value: doc.chunk_count ?? 0 },
    { label: "三元组数", value: doc.triple_count ?? 0 },
    { label: "版本", value: doc.version ?? 1 },
  ]
  return (
    <>
      <div className="space-y-2 px-4 py-3">
        <h3 className="text-[14px] leading-[21px] font-medium wrap-anywhere">{doc.title}</h3>
        <DocumentType value={doc.doc_type} />
      </div>
      <MetricStrip className="border-t border-[var(--line-subtle)]">
        {metrics.map(({ label, value }) => (
          <MetricCell key={label} className="px-2 text-center">
            <div className="text-[12px] leading-[18px] text-muted-foreground">{label}</div>
            <div className="font-medium tabular-nums">{value}</div>
          </MetricCell>
        ))}
      </MetricStrip>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 px-4 py-3 text-[13px] leading-[20px] [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
        <dt>作者</dt>
        <dd>{doc.authors?.join("、") || "—"}</dd>
        <dt>出版物</dt>
        <dd>{doc.venue || "—"}</dd>
        <dt>年份</dt>
        <dd className="tabular-nums">{doc.published_year ?? "—"}</dd>
        {doc.doi && (
          <>
            <dt>DOI</dt>
            <dd className="font-mono">{doc.doi}</dd>
          </>
        )}
        {source && (
          <>
            <dt>来源</dt>
            <dd>
              <a
                href={source}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                查看来源
              </a>
            </dd>
          </>
        )}
      </dl>
      <div className="space-y-2 border-t border-[var(--line-subtle)] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <LibrarySelect
            label="引文格式"
            items={formatItems}
            value={format}
            onChange={(value) => {
              setFormat(value)
              setCopied(false)
              copy.reset()
            }}
          />
          <Action
            variant="outline"
            size="sm"
            disabled={copy.busy}
            onClick={() => {
              setCopied(false)
              void copy.run(async () => {
                await navigator.clipboard.writeText(citationText(doc, format))
                setCopied(true)
              })
            }}
          >
            <Icons.Copy />
            复制引文
          </Action>
        </div>
        {copied && (
          <p role="status" className="text-[12px] text-muted-foreground">
            已复制引文
          </p>
        )}
        <Feedback error={copy.error} />
      </div>
    </>
  )
}

function DocumentChunks({ id }: { id: string }) {
  const options = useLibraryOptions()
  const [page, setPage] = useState(1)
  const chunks = useQuery(
    listLibraryDocumentChunksOptions({
      ...options,
      path: { doc_id: id },
      query: { page, page_size: 20 },
    }),
  )
  return (
    <section aria-label="解析切片">
      <ListGroupHeader>解析切片</ListGroupHeader>
      {chunks.data?.degraded && <Degraded reason={chunks.data.reason} />}
      <QueryStatus
        pending={chunks.isPending}
        error={chunks.error}
        onRetry={() => void chunks.refetch()}
        empty={chunks.isSuccess && !chunks.data.degraded && !chunks.data.items?.length}
        emptyMessage="暂无解析切片"
      />
      {chunks.isSuccess &&
        !chunks.data.degraded &&
        chunks.data.items?.map((item) => (
          <article
            key={item.id}
            className="space-y-1 border-b border-[var(--line-subtle)] px-4 py-3 text-[14px] leading-[21px] wrap-anywhere"
          >
            <div className="flex flex-wrap items-center gap-x-2 text-[12px] leading-[18px] text-muted-foreground">
              <span className="tabular-nums">第 {item.page_no ?? 1} 页</span>
              <Chip>{contentTypes[item.content_type] ?? item.content_type}</Chip>
              {item.section_path && <span>{item.section_path}</span>}
            </div>
            <p className="whitespace-pre-wrap">{item.content}</p>
            {item.latex_content && (
              <p
                className="font-mono text-[13px] leading-[20px] whitespace-pre-wrap"
                aria-label="LaTeX 公式"
              >
                {item.latex_content}
              </p>
            )}
          </article>
        ))}
      <PageControls page={page} total={chunks.data?.total ?? 0} change={setPage} />
    </section>
  )
}

function DocumentInspector({
  id,
  close,
  returnFocus,
}: {
  id: string
  close: () => void
  returnFocus: () => HTMLElement | null
}) {
  const options = useLibraryOptions()
  const detail = useQuery(getLibraryDocumentOptions({ ...options, path: { doc_id: id } }))
  const narrow = "(max-width: 1279px)"
  const [drawer, setDrawer] = useState(() => window.matchMedia?.(narrow).matches ?? false)
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const media = window.matchMedia?.(narrow)
    const update = (event: MediaQueryListEvent) => setDrawer(event.matches)
    media?.addEventListener("change", update)
    return () => media?.removeEventListener("change", update)
  }, [])
  useEffect(() => {
    if (!drawer) closeButton.current?.focus()
  }, [drawer])
  const closeControl = (
    <Button
      ref={closeButton}
      variant="ghost"
      size="icon-sm"
      aria-label="关闭文献详情"
      onClick={close}
    >
      <Icons.Close />
    </Button>
  )
  const content = (
    <>
      {detail.data?.degraded && <Degraded reason={detail.data.reason} />}
      <QueryStatus
        pending={detail.isPending}
        error={detail.error}
        onRetry={() => void detail.refetch()}
      />
      {detail.isSuccess && !detail.data.degraded && detail.data.document && (
        <>
          <DocumentMetadata doc={detail.data.document} />
          <DocumentChunks id={id} />
        </>
      )}
    </>
  )
  if (drawer) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent
          initialFocus={closeButton}
          finalFocus={returnFocus}
          className="top-0 right-0 bottom-0 left-auto block h-dvh max-h-none w-[min(348px,100vw)] translate-x-0 translate-y-0 rounded-none bg-[var(--bg-panel)]"
        >
          <DialogHeader className={inspectorHeader}>
            <DialogTitle>文献详情</DialogTitle>
            {closeControl}
          </DialogHeader>
          {content}
        </DialogContent>
      </Dialog>
    )
  }
  return (
    <aside
      aria-label="文献详情"
      className="w-[348px] shrink-0 overflow-y-auto overscroll-contain border-l border-border bg-[var(--bg-panel)]"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) close()
      }}
    >
      <div className={inspectorHeader}>
        <h2 className="text-[13px] leading-[20px] font-medium">文献详情</h2>
        {closeControl}
      </div>
      {content}
    </aside>
  )
}

function Search({ qa = false, open }: { qa?: boolean; open: OpenDocument }) {
  const options = useLibraryOptions()
  const cache = useQueryClient()
  const action = useAction()
  const copy = useAction()
  const [copyStatus, setCopyStatus] = useState<CopyStatus>()
  const [type, setType] = useState<LibraryDocType | "">("")
  const [result, setResult] = useState<RetrieveResult | QaResult>()
  const queryLabel = qa ? "研究问题" : "检索词"
  const channelNames = { keyword: "关键词", vector: "向量", graph: "图谱" }
  const channelLabels: Record<string, string> = {
    ok: "正常",
    disabled: "已关闭",
    unconfigured: "未配置",
    error: "异常",
  }
  const hits = result && "items" in result ? result.items : undefined
  const answer = result && "answer" in result ? result : undefined
  return (
    <>
      <form
        className="space-y-3 border-b border-[var(--line-subtle)] px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const body = {
            query: String(fields.get("query") ?? "").trim(),
            top_k: Number(fields.get("top_k")),
          }
          void action.run(async () => {
            setCopyStatus(undefined)
            copy.reset()
            setResult(undefined)
            if (qa) {
              const { data } = await askLibraryQuestion({
                ...options,
                body: zLibraryQuestionRequest.parse(body),
              })
              setResult(data)
            } else {
              const { data } = await retrieveLibrary({
                ...options,
                body: zLibraryRetrieveRequest.parse({ ...body, doc_types: type ? [type] : [] }),
              })
              setResult(data)
            }
          })
        }}
      >
        <fieldset disabled={action.busy} className="min-w-0 space-y-3">
          <Field label={queryLabel}>
            <Textarea name="query" required maxLength={2000} rows={2} />
          </Field>
          <div className="flex flex-wrap items-end gap-3">
            {!qa && (
              <div className="space-y-1.5">
                <p aria-hidden="true" className="text-[13px] font-medium text-muted-foreground">
                  文献类型
                </p>
                <TypeSelect value={type} onChange={setType} />
              </div>
            )}
            <Field label="返回条数">
              <Input
                className="w-20 tabular-nums"
                name="top_k"
                type="number"
                min={1}
                max={50}
                defaultValue={8}
                required
              />
            </Field>
            <Button type="submit" size="sm" className="h-9">
              {action.busy ? "正在请求…" : qa ? "生成回答" : "开始检索"}
            </Button>
          </div>
        </fieldset>
        <Feedback error={action.error} />
      </form>
      {result?.degraded && <Degraded reason={result.reason} />}
      {result && !result.degraded && "channel_status" in result && (
        <div
          aria-label="检索通道状态"
          role="group"
          className="flex flex-wrap gap-3 border-b border-[var(--line-subtle)] px-4 py-2 text-[13px]"
        >
          {Object.entries(channelNames).map(([key, label]) => (
            <div className="flex items-center gap-1.5" key={key}>
              {label}
              <Chip>{channelLabels[result.channel_status?.[key] ?? ""] ?? "未知"}</Chip>
            </div>
          ))}
        </div>
      )}
      {hits && !result?.degraded && (
        <section aria-label="命中片段">
          <ListGroupHeader>命中片段</ListGroupHeader>
          <QueryStatus
            pending={false}
            error={null}
            empty={!hits.length}
            emptyMessage="未找到相关片段"
          />
          {copyStatus &&
            (copyStatus.copied ? (
              <p className="px-4 py-2 text-[12px] text-muted-foreground" role="status">
                已复制引文
              </p>
            ) : (
              <Degraded reason={copyStatus.reason} />
            ))}
          <Feedback error={copy.error} />
          {hits.map((hit) => (
            <article
              key={hit.chunk_id}
              className="space-y-2 border-b border-[var(--line-subtle)] px-4 py-3 text-[14px] leading-[21px] wrap-anywhere"
            >
              <h3 className="font-medium">{hit.document_title}</h3>
              <p className="text-[12px] leading-[18px] text-muted-foreground">
                第 {hit.page_no} 页{hit.section_path && ` · ${hit.section_path}`}
              </p>
              <p className="whitespace-pre-wrap">{hit.quote}</p>
              <div className="flex flex-wrap gap-2">
                <Action
                  variant="outline"
                  onClick={(event) => open(hit.document_id, event.currentTarget)}
                >
                  查看文献
                </Action>
                <Action
                  variant="outline"
                  disabled={copy.busy || action.busy}
                  onClick={() => {
                    setCopyStatus(undefined)
                    void copy.run(async () => {
                      const detail = await cache.fetchQuery(
                        getLibraryDocumentOptions({
                          ...options,
                          path: { doc_id: hit.document_id },
                        }),
                      )
                      if (detail.degraded) {
                        setCopyStatus({ copied: false, reason: detail.reason })
                        return
                      }
                      if (!detail.document) throw new Error("文献详情不可用")
                      await navigator.clipboard.writeText(
                        citationText(detail.document, "gb-t-7714-2015"),
                      )
                      setCopyStatus({ copied: true })
                    })
                  }}
                >
                  <Icons.Copy />
                  复制引文
                </Action>
              </div>
            </article>
          ))}
        </section>
      )}
      {answer && !answer.degraded && (
        <>
          <section aria-label="溯源回答">
            <ListGroupHeader>溯源回答</ListGroupHeader>
            <p className="px-4 py-3 text-[14px] leading-[21px] whitespace-pre-wrap wrap-anywhere">
              {answer.answer}
            </p>
          </section>
          <section aria-label="引用来源">
            <ListGroupHeader>引用来源</ListGroupHeader>
            <QueryStatus
              pending={false}
              error={null}
              empty={!answer.citations?.length}
              emptyMessage="暂无引用来源"
            />
            {answer.citations?.map((item) => (
              <ListRow key={item.chunk_id} twoLine>
                <div className="min-w-0 wrap-anywhere">
                  <Button
                    variant="link"
                    className={titleButton}
                    onClick={(event) => open(item.document_id, event.currentTarget)}
                  >
                    [{item.index}] {item.document_title}
                  </Button>
                  <p className="text-[12px] leading-[18px] text-muted-foreground">
                    第 {item.page_no} 页{item.section_path && ` · ${item.section_path}`}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap">{item.quote}</p>
                </div>
              </ListRow>
            ))}
          </section>
        </>
      )}
    </>
  )
}

export default function LibraryPage() {
  const [tab, setTab] = useState(tabs[0])
  const [doc, setDoc] = useState<string>()
  const [viewMode, setViewMode] = useState(readViewMode)
  const trigger = useRef<HTMLElement | null>(null)
  const open: OpenDocument = (id, clicked) => {
    trigger.current = clicked
    setDoc(id)
  }
  function close() {
    setDoc(undefined)
    trigger.current?.focus()
  }
  function changeViewMode(mode: ViewMode) {
    setViewMode(mode)
    try {
      localStorage.setItem(viewModeKey, mode)
    } catch {
      // The catalog still works when storage is disabled.
    }
  }
  return (
    <Tabs
      className="h-full min-h-0"
      value={tab}
      onValueChange={(next) => {
        setDoc(undefined)
        setTab(next)
      }}
    >
      <TopbarContent
        leading={
          <TabsList variant="topbar" aria-label="文献中心功能">
            {tabs.map((item) => (
              <TabsTrigger key={item} value={item} variant="topbar">
                {item}
              </TabsTrigger>
            ))}
          </TabsList>
        }
        actions={
          tab === tabs[0] ? (
            <div role="group" aria-label="视图方式" className="flex items-center gap-0.5">
              <Action
                size="icon-sm"
                aria-label="网格视图"
                title="网格视图"
                aria-pressed={viewMode === "grid"}
                className="aria-pressed:bg-accent aria-pressed:text-foreground"
                onClick={() => changeViewMode("grid")}
              >
                <Icons.Grid />
              </Action>
              <Action
                size="icon-sm"
                aria-label="列表视图"
                title="列表视图"
                aria-pressed={viewMode === "list"}
                className="aria-pressed:bg-accent aria-pressed:text-foreground"
                onClick={() => changeViewMode("list")}
              >
                <Icons.List />
              </Action>
            </div>
          ) : undefined
        }
      />
      <div className="flex h-full min-h-0">
        <div className="min-w-0 flex-1 overflow-auto">
          <TabsContent value={tabs[0]} keepMounted className="mt-0 focus-visible:ring-inset">
            <Catalog
              selected={tab === tabs[0] ? doc : undefined}
              viewMode={viewMode}
              open={open}
              selectedTriggerRef={(button) => {
                if (button) trigger.current = button
              }}
            />
          </TabsContent>
          <TabsContent value={tabs[1]} keepMounted className="mt-0 focus-visible:ring-inset">
            <Search open={open} />
          </TabsContent>
          <TabsContent value={tabs[2]} keepMounted className="mt-0 focus-visible:ring-inset">
            <Search qa open={open} />
          </TabsContent>
        </div>
        {doc && (
          <DocumentInspector key={doc} id={doc} close={close} returnFocus={() => trigger.current} />
        )}
      </div>
    </Tabs>
  )
}
