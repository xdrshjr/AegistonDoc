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
import { useAuthClient } from "../auth"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody } from "../components/dialog"
import { Tabs, TabsList, TabsTrigger } from "../components/tabs"
import { Button } from "../components/button"
import { Badge } from "../components/badge"
import { Alert } from "../components/alert"
import { Icons } from "../components/icons"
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
export function Feedback({ error }: { error: unknown }) {
  return error ? <Alert variant="destructive">{errorText(error)}</Alert> : null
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
  close,
  children,
}: {
  title: string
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
        <DialogHeader className="flex items-center justify-between">
          <DialogTitle>{title}</DialogTitle>
          <Action aria-label="关闭" onClick={close}>
            <Icons.Close />
          </Action>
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
}: {
  items: string[]
  value: string
  change: (v: string) => void
  wide?: boolean
}) {
  return (
    <Tabs value={value} onValueChange={(v) => change(String(v))}>
      <TabsList className={wide ? "grid w-full grid-cols-2" : ""}>
        {items.map((i) => (
          <TabsTrigger key={i} value={i}>
            {i}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[12px] text-muted-foreground">
      {label}
      {children}
    </label>
  )
}
export function Select(props: ComponentProps<"select">) {
  return (
    <select
      {...props}
      className="h-7 rounded-[6px] border border-input bg-card px-2 text-[12px] font-medium text-foreground"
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
    <div className="flex items-center justify-end gap-2 p-2 font-mono tabular-nums">
      <Action disabled={page <= 1} onClick={() => change(page - 1)}>
        上一页
      </Action>
      {page} / {Math.max(1, Math.ceil(total / 20))}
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
}: {
  pending: boolean
  error: unknown
  empty?: boolean
}) {
  return error ? (
    <Feedback error={error} />
  ) : pending || empty ? (
    <p role="status" className="px-5 py-4 text-muted-foreground">
      {pending ? "正在加载…" : "暂无记录"}
    </p>
  ) : null
}
