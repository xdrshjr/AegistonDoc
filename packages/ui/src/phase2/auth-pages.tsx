import { useEffect, useState, type ReactNode } from "react"
import { Navigate, useLocation, useNavigate } from "react-router"
import { useForm, useWatch } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import {
  zLoginRequest,
  zRegisterRequest,
  zChangePasswordRequest,
} from "@workspace/api-client/collab/zod"

import { Button } from "../components/button"
import { Input } from "../components/input"
import { Icons, IconSlot } from "../components/icons"
import { ThemeCycleButton } from "../components/theme-provider"
import { Action, Chip, Feedback, Field, Segments, useAction, useDomain, useLogout } from "./common"

function AuthLayout({ force = false, children }: { force?: boolean; children: ReactNode }) {
  const { domain } = useDomain(),
    collab = domain === "collab"
  return (
    <main
      className="relative flex min-h-dvh items-center justify-center px-4 py-12"
      style={{
        background:
          "radial-gradient(640px circle at 50% 0%, var(--accent-soft), transparent 70%), var(--bg-panel)",
      }}
    >
      <div className="absolute top-4 right-4">
        <ThemeCycleButton />
      </div>
      <div className="w-full max-w-[348px]">
        <header className="mb-6 flex flex-col items-center text-center">
          <span className="mb-4 grid size-9 place-items-center rounded-[8px] bg-primary text-primary-foreground">
            {collab ? <Icons.Doc size={18} /> : <Icons.Graph size={18} />}
          </span>
          <h1 className="text-[20px] leading-[28px] font-semibold">
            {force
              ? "设置个人登录密码"
              : collab
                ? "登录 AegistonDoc 协作工作台"
                : "登录 AegistonDoc 学术知识库"}
          </h1>
          <p className="mt-2 text-[14px] leading-[21px] text-muted-foreground">
            {force
              ? "首次激活需更新管理员签发的一次性初始密码"
              : collab
                ? "中国电科 36 所 · 生成式智能学术人机协作系统"
                : "信号处理多模态解析、混合检索与知识图谱平台"}
          </p>
        </header>
        {children}
        <footer className="mt-8 flex flex-wrap justify-center gap-2">
          <Chip mono dot="emerald">
            FORCE RLS
          </Chip>
          <Chip mono>Argon2id</Chip>
          <Chip mono>{collab ? "甲方专有域" : "乙方服务域"}</Chip>
        </footer>
      </div>
    </main>
  )
}

function passwordValid(p: string, u: string) {
  return zRegisterRequest.shape.password.safeParse(p).success && p.toLowerCase() !== u.toLowerCase()
}

function Strength({ password, username }: { password: string; username: string }) {
  const valid = passwordValid(password, username),
    classes = [/[A-Z]/, /[a-z]/, /[0-9]/, /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/].filter((r) =>
      r.test(password),
    ).length
  const score = valid
    ? 4
    : Math.min(3, classes + Number(password.length >= 10 && password.length <= 64))
  return (
    <div className="space-y-1">
      <div className="grid grid-cols-4 gap-1">
        {[1, 2, 3, 4].map((n) => (
          <span
            key={n}
            className="h-[3px] rounded-full"
            style={{
              background:
                n > score
                  ? "var(--line-panel)"
                  : valid
                    ? "var(--status-success)"
                    : "var(--status-warning)",
            }}
          />
        ))}
      </div>
      <p className="text-[12px] leading-[18px] text-muted-foreground">
        10–64 位 · 大小写/数字/符号至少 3 类 · 与工号不同 {valid && " · 符合安全策略"}
      </p>
    </div>
  )
}

function useReturnPath() {
  const location = useLocation()
  const from = location.state?.from as
    | { pathname?: string; search?: string; hash?: string }
    | undefined
  return (from?.pathname ?? "/") + (from?.search ?? "") + (from?.hash ?? "")
}

function LoginForm({ restoring }: { restoring: boolean }) {
  const { sdk, options, store } = useDomain(),
    enter = store.getState().setSession,
    action = useAction(),
    [show, setShow] = useState(false)
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ resolver: zodResolver(zLoginRequest) })
  return (
    <form
      className="grid gap-3"
      onSubmit={handleSubmit((body) =>
        action.run(async () => enter((await sdk.login({ ...options, body })).data)),
      )}
    >
      <Field label="工号 / 用户名">
        <Input autoComplete="username" required {...register("username")} />
      </Field>
      <div className="relative">
        <Field label="登录密码">
          <Input
            className="pr-10"
            type={show ? "text" : "password"}
            autoComplete="current-password"
            required
            {...register("password")}
          />
        </Field>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="absolute right-1 bottom-1"
          aria-label={show ? "隐藏密码" : "显示密码"}
          onClick={() => setShow(!show)}
        >
          <IconSlot>{show ? <Icons.EyeOff /> : <Icons.Eye />}</IconSlot>
        </Button>
      </div>
      <Feedback error={action.error ?? Object.values(errors)[0]?.message} />
      <Button type="submit" disabled={restoring || action.busy}>
        继续进入工作台
      </Button>
    </form>
  )
}

function RegisterForm({ restoring }: { restoring: boolean }) {
  const { sdk, options, store } = useDomain(),
    enter = store.getState().setSession,
    action = useAction()
  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(
      zRegisterRequest.refine((body) => passwordValid(body.password, body.username), {
        path: ["password"],
        message: "密码须符合安全策略，且与工号不同",
      }),
    ),
  })
  const password = useWatch({ control, name: "password" }) ?? "",
    username = useWatch({ control, name: "username" }) ?? ""
  return (
    <form
      className="grid gap-3"
      onSubmit={handleSubmit((body) =>
        action.run(async () => enter((await sdk.registerByInvite({ ...options, body })).data)),
      )}
    >
      <Field label="受控邀请码">
        <Input required {...register("invite_code")} />
      </Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="工号">
          <Input required autoComplete="username" {...register("username")} />
        </Field>
        <Field label="姓名">
          <Input required {...register("display_name")} />
        </Field>
      </div>
      <Field label="部门（可选）">
        <Input {...register("department")} />
      </Field>
      <Field label="自设登录强密码">
        <Input type="password" autoComplete="new-password" {...register("password")} />
      </Field>
      <Strength password={password} username={username} />
      <Feedback error={action.error ?? Object.values(errors)[0]?.message} />
      <Button
        type="submit"
        disabled={restoring || action.busy || !passwordValid(password, username)}
      >
        激活账号
      </Button>
    </form>
  )
}

export function LoginPage() {
  const returnPath = useReturnPath()
  const { bootstrapAuthSession, store } = useDomain(),
    ready = store((s) => s.bootstrapped),
    token = store((s) => s.accessToken),
    mustChange = store((s) => s.mustChangePassword)
  const [tab, setTab] = useState("工号登录"),
    [failure, setFailure] = useState<unknown>(null)
  useEffect(() => {
    if (!ready) void bootstrapAuthSession().catch(setFailure)
  }, [ready, bootstrapAuthSession])
  if (token) return <Navigate replace to={mustChange ? "/force-change-password" : returnPath} />
  return (
    <AuthLayout>
      <div className="grid gap-4">
        <Segments items={["工号登录", "邀请码激活"]} value={tab} change={setTab} wide />
        {tab === "工号登录" ? (
          <LoginForm restoring={!ready} />
        ) : (
          <RegisterForm restoring={!ready} />
        )}
        {!ready && (
          <p role="status" className="text-[13px] leading-[20px] text-muted-foreground">
            正在恢复会话…
          </p>
        )}
        <Feedback error={failure} />
      </div>
    </AuthLayout>
  )
}

export function ChangePage() {
  const { sdk, options, store } = useDomain(),
    username = store((s) => s.user?.username ?? ""),
    action = useAction(),
    logout = useLogout(),
    navigate = useNavigate()
  const {
    register,
    control,
    handleSubmit,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(
      zChangePasswordRequest.refine(
        (body) =>
          passwordValid(body.new_password, username) && body.new_password !== body.old_password,
        { path: ["new_password"], message: "新密码须符合安全策略，且与工号和初始密码不同" },
      ),
    ),
  })
  const password = useWatch({ control, name: "new_password" }) ?? "",
    old = useWatch({ control, name: "old_password" }) ?? ""
  return (
    <AuthLayout force>
      <form
        className="grid gap-3"
        onSubmit={handleSubmit((body) =>
          action.run(async () => {
            const { data } = await sdk.changePassword({ ...options, body })
            store.getState().setSession(data)
            void navigate("/", { replace: true })
          }),
        )}
      >
        <div className="flex items-center justify-between rounded-[6px] border border-[var(--line-panel)] bg-secondary px-3 py-2 text-[13px] leading-[20px]">
          <span className="text-muted-foreground">当前受控工号</span>
          <span className="font-medium text-foreground">{username}</span>
        </div>
        <Field label="一次性初始密码">
          <Input
            type="password"
            autoComplete="current-password"
            required
            {...register("old_password")}
          />
        </Field>
        <Field label="新密码">
          <Input
            type="password"
            autoComplete="new-password"
            required
            {...register("new_password")}
          />
        </Field>
        <Strength password={password} username={username} />
        {password && password === old && (
          <p role="alert" className="text-[12px] leading-[18px] text-destructive">
            新密码须与初始密码不同
          </p>
        )}
        <Feedback error={action.error ?? Object.values(errors)[0]?.message} />
        <Button
          type="submit"
          disabled={action.busy || !passwordValid(password, username) || password === old}
        >
          确认更新并进入工作台
        </Button>
        <Action size="sm" onClick={() => void action.run(logout)}>
          退出当前账号
        </Action>
      </form>
    </AuthLayout>
  )
}
