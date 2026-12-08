import {
  createContext,
  useContext,
  useRef,
  useState,
  type ReactNode,
  type ComponentProps,
} from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router"
import * as collab from "@workspace/api-client/collab"
import * as kb from "@workspace/api-client/kb"
import { cn } from "cn"
import { useAuthClient } from "../auth"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogBody,
} from "../components/dialog"
import { Tabs, TabsList, TabsTrigger } from "../components/tabs"
import { Button } from "../components/button"
import { Badge } from "../components/badge"
import { Alert } from "../components/alert"
import { TopbarContent } from "../components/sidebar"
import { Icons, IconSlot } from "../components/icons"

export type Domain = "collab" | "kb"
export const DomainContext = createContext<Domain>("collab")

export function useDomain() {
  const domain = useContext(DomainContext)
  const auth = useAuthClient()
  return {
    domain,
    sdk: domain === "collab" ? collab : kb,
    ...auth,
    options: { client: auth.client, throwOnError: true as const },
  }
}

export function useLogout() {
  const { sdk, options, store } = useDomain(),
    cache = useQueryClient(),
    navigate = useNavigate()
  return async () => {
    try {
      await sdk.logout(options)
    } finally {
      store.getState().clearSession()
      cache.clear()
      void navigate("/login", { replace: true })
    }
  }
}

function record(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null ? Object.fromEntries(Object.entries(x)) : {}
}

export function errorText(error: unknown): string {
  if (typeof error === "string") return error
  const response = record(record(error).response),
    data = record(response.data),
    payload =
      typeof data.detail === "object" && data.detail !== null && !Array.isArray(data.detail)
        ? record(data.detail)
        : data,
    code = payload.code
  if (code === "LOGIN_RATE_LIMITED" || (response.status === 429 && !code))
    return "连续核验未通过，当前会话已进入 15 分钟冷却保护"
  const known: Record<string, string> = {
    INVALID_CREDENTIALS: "工号或密码错误",
    INVALID_INVITE: "邀请码无效、已过期或已用尽",
    USERNAME_EXISTS: "该工号已存在",
    LAST_OWNER: "需要保留至少一位空间所有者",
    ALREADY_MEMBER: "该成员已在空间内",
    INVALID_CSV: "CSV 文件格式无效",
    KB_SOURCE_NAME_EXISTS: "该采集源名称已存在",
    KB_SOURCE_NOT_FOUND: "采集源不存在",
    KB_GLOSSARY_TERM_EXISTS: "该规范词已存在",
    KB_DOCUMENT_NOT_FOUND: "文献不存在",
    LIBRARY_DOCUMENT_NOT_FOUND: "文献不存在或已下架",
    SERVICE_KEY_NOT_FOUND: "服务密钥不存在",
    SERVICE_KEY_NAME_EXISTS: "该服务密钥名称已存在",
    SERVICE_KEY_REVOKED: "该服务密钥已吊销",
    KB_EVAL_DATASET_NOT_FOUND: "评测集不存在",
    KB_EVAL_DATASET_EXISTS: "该评测集名称已存在",
    KB_EVAL_ITEM_NOT_FOUND: "黄金评测样本不存在",
    KB_EVAL_RUN_NOT_FOUND: "评测运行记录不存在",
    INVALID_ZIP: "无法读取 ZIP 压缩包",
    INVALID_ZIP_PATH: "ZIP 包含不安全的文件路径",
    INVALID_PDF: "PDF 文件格式无效",
    UPLOAD_TOO_LARGE: "上传文件数量或大小超出限制",
    NO_SUPPORTED_FILES: "没有找到支持的 PDF、Markdown 或文本文件",
    KB_DOCUMENT_PARSING: "文献正在解析，请稍后重试",
    KB_PARSE_DISPATCH_FAILED: "无法派发文献解析任务",
    KB_EMBEDDING_SPACE_IN_USE: "当前知识库已存在切片向量，修改或删除向量空间前须先完成重建",
    KB_EMBEDDING_UNCONFIGURED: "Embedding 槽位未配置或已停用",
    KB_EMBEDDING_MODEL_MISMATCH: "当前 Embedding 模型与库内已有向量模型不一致，请先重建向量",
    KB_EMBEDDING_FAILED: "Embedding 模型调用失败",
    KB_CHUNK_CONTENT_EMPTY: "切片正文为空，无法生成向量",
    KB_CHUNK_REEMBED_CONFLICT: "切片在重算期间已变更，请刷新后重试",
    CRAWL_RUN_NOT_RETRYABLE: "当前采集任务无法重跑",
    CRAWL_DISPATCH_FAILED: "无法派发采集任务",
  }
  const detail = payload.message ?? payload.detail
  const message = Array.isArray(detail)
    ? detail.map((x) => [record(x).loc, record(x).msg].flat().join(" ")).join(" · ")
    : typeof detail === "string"
      ? detail
      : undefined
  if (typeof code === "string") return [code, known[code], message].filter(Boolean).join(" · ")
  const issues = record(error).issues
  if (Array.isArray(issues) && issues.length > 0) {
    const formatted = issues
      .map((issue) => {
        const item = record(issue)
        const path = Array.isArray(item.path) ? item.path.join(".") : ""
        return [path, typeof item.message === "string" ? item.message : ""]
          .filter(Boolean)
          .join(" ")
      })
      .filter(Boolean)
      .join(" · ")
    if (formatted) return formatted
  }
  return message ?? (error instanceof Error ? error.message : "请求失败，请重试")
}

export function Feedback({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null
  return (
    <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
      <span>{errorText(error)}</span>
      {onRetry && (
        <Button type="button" size="xs" variant="outline" onClick={onRetry}>
          重试
        </Button>
      )}
    </Alert>
  )
}

export function useAction() {
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false),
    lock = useRef(false)
  async function run(action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setError(null)
    setBusy(true)
    try {
      await action()
    } catch (e) {
      setError(e)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { error, busy, run, reset: () => setError(null) }
}

export function Modal({
  title,
  description,
  close,
  children,
}: {
  title: string
  description?: ReactNode
  close: () => void
  children: ReactNode
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent>
        <DialogHeader className="flex items-start justify-between gap-3">
          <div className="grid gap-1">
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </div>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭" onClick={close}>
            <IconSlot>
              <Icons.Close />
            </IconSlot>
          </Button>
        </DialogHeader>
        <DialogBody className="space-y-3">{children}</DialogBody>
      </DialogContent>
    </Dialog>
  )
}

export function Action(props: ComponentProps<typeof Button>) {
  return <Button size="xs" variant="ghost" {...props} />
}

export function Chip(props: ComponentProps<typeof Badge>) {
  return <Badge variant="ghost" {...props} />
}

export function Segments({
  items,
  value,
  change,
  wide = false,
  variant = "default",
  className,
  children,
}: {
  items: string[]
  value: string
  change: (v: string) => void
  wide?: boolean
  variant?: "default" | "topbar"
  className?: string
  children?: ReactNode
}) {
  const list = (
    <TabsList variant={variant} className={wide ? "grid w-full grid-cols-2" : undefined}>
      {items.map((item) => (
        <TabsTrigger key={item} value={item} variant={variant}>
          {item}
        </TabsTrigger>
      ))}
    </TabsList>
  )
  return (
    <Tabs className={className} value={value} onValueChange={(v) => change(String(v))}>
      {variant === "topbar" ? <TopbarContent leading={list} /> : list}
      {children}
    </Tabs>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[13px] leading-[20px] font-medium text-muted-foreground">
      {label}
      {children}
    </label>
  )
}

export function Select({ className, ...props }: ComponentProps<"select">) {
  return (
    <select
      {...props}
      className={cn(
        "h-9 rounded-[6px] border border-input bg-[var(--bg-subtle)] px-3 text-[13px] leading-[20px] font-medium text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
        className,
      )}
    />
  )
}

export function Choices({ items }: { items: readonly string[] }) {
  return items.map((v) => <option key={v}>{v}</option>)
}

export function PageControls({
  page,
  total,
  change,
}: {
  page: number
  total: number
  change: (p: number) => void
}) {
  if (total <= 20 && page === 1) return null
  return (
    <div className="flex items-center justify-end gap-2 px-4 py-2 text-[12px] leading-[18px] tabular-nums">
      <Action disabled={page <= 1} onClick={() => change(page - 1)}>
        上一页
      </Action>
      <span>
        {page} / {Math.max(1, Math.ceil(total / 20))}
      </span>
      <Action disabled={page * 20 >= total} onClick={() => change(page + 1)}>
        下一页
      </Action>
    </div>
  )
}

export function QueryStatus({
  pending,
  error,
  empty,
  onRetry,
  filtered,
  onResetFilters,
  emptyMessage,
  emptyAction,
}: {
  pending: boolean
  error: unknown
  empty?: boolean
  onRetry?: () => void
  filtered?: boolean
  onResetFilters?: () => void
  emptyMessage?: string
  emptyAction?: ReactNode
}) {
  if (error) return <Feedback error={error} onRetry={onRetry} />
  if (pending) {
    return (
      <p role="status" className="px-4 py-4 text-[13px] leading-[20px] text-muted-foreground">
        正在加载…
      </p>
    )
  }
  if (empty) {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center gap-3 px-4 py-4 text-[13px] leading-[20px] text-muted-foreground"
      >
        <span>{emptyMessage ?? (filtered ? "未找到匹配记录" : "暂无记录")}</span>
        {filtered && onResetFilters ? (
          <Action variant="outline" size="sm" onClick={onResetFilters}>
            清除筛选
          </Action>
        ) : (
          !filtered && emptyAction
        )}
      </div>
    )
  }
  return null
}
