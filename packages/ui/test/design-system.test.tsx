// @vitest-environment jsdom
/// <reference types="node" />
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { Alert } from "../src/components/alert"
import { Badge } from "../src/components/badge"
import { Button } from "../src/components/button"
import { Input } from "../src/components/input"
import {
  ThemeProvider,
  ThemeToggle,
  ThemeCycleButton,
  useTheme,
} from "../src/components/theme-provider"

import { Icons, IconSlot, StatusRing, LoadBars } from "../src/components/icons"
import {
  SidebarLayout,
  Sidebar,
  SidebarInset,
  WorkbenchTopbar,
  SubToolbar,
} from "../src/components/sidebar"
import { ListGroupHeader, ListRow } from "../src/components/table"

const root = document.documentElement

function mockSystemTheme(matches: boolean) {
  const media = Object.assign(new EventTarget(), { matches })
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media),
  )
  return (matches: boolean) => {
    media.matches = matches
    act(() => {
      media.dispatchEvent(new Event("change"))
    })
  }
}

afterEach(() => {
  cleanup()
  root.classList.remove("dark", "light")
  delete root.dataset.app
  vi.restoreAllMocks()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it.each([
  ["collab", undefined, "light"],
  ["collab", false, "light"],
  ["collab", true, "dark"],
  ["kb", undefined, "light"],
  ["kb", false, "light"],
  ["kb", true, "dark"],
] as const)(
  "defaults the %s workbench to system (prefers dark: %s, appearance: %s)",
  (app, matches, appearance) => {
    if (matches === undefined) vi.stubGlobal("matchMedia", undefined)
    else mockSystemTheme(matches)

    const renderedDark: boolean[] = []
    function ThemeProbe() {
      const { dark } = useTheme()
      renderedDark.push(dark)
      return <ThemeToggle />
    }

    render(
      <ThemeProvider app={app}>
        <ThemeProbe />
      </ThemeProvider>,
    )
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "界面主题" }).value).toBe(
      "system",
    )
    expect(renderedDark[0]).toBe(appearance === "dark")
    expect(root.dataset.app).toBe(app)
    expect(root.classList.contains("light")).toBe(appearance === "light")
    expect(root.classList.contains("dark")).toBe(appearance === "dark")
  },
)

it("cycles light and dark, persists the choice and ignores the unmodified d key", () => {
  mockSystemTheme(false)
  const shell = (
    <ThemeProvider app="kb">
      <ThemeCycleButton />
    </ThemeProvider>
  )
  const view = render(shell)
  expect(root.classList.contains("light")).toBe(true)
  fireEvent.click(screen.getByRole("button", { name: "切换至暗色" }))
  expect(root.classList.contains("dark")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("dark")
  fireEvent.keyDown(document.body, { key: "d" })
  expect(root.classList.contains("dark")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("dark")
  view.unmount()
  root.classList.remove("dark")
  render(shell)
  expect(root.classList.contains("dark")).toBe(true)
  fireEvent.click(screen.getByRole("button", { name: "切换至亮色" }))
  expect(root.classList.contains("light")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("light")
})

it("tracks system changes by default and keeps explicit light and dark choices", () => {
  const setSystemDark = mockSystemTheme(true)
  render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>,
  )
  const toggle = screen.getByRole("combobox", { name: "界面主题" })
  expect(root.classList.contains("dark")).toBe(true)
  setSystemDark(false)
  expect(root.classList.contains("light")).toBe(true)
  fireEvent.change(toggle, { target: { value: "light" } })
  setSystemDark(true)
  expect(root.classList.contains("light")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("light")
  fireEvent.change(toggle, { target: { value: "dark" } })
  setSystemDark(false)
  expect(root.classList.contains("dark")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("dark")
})

it("falls back to system and keeps in-tab choices when storage throws", () => {
  mockSystemTheme(true)
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("Storage access denied", "SecurityError")
  })
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Storage access denied", "SecurityError")
  })
  render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>,
  )
  const toggle = screen.getByRole<HTMLSelectElement>("combobox", { name: "界面主题" })
  expect(toggle.value).toBe("system")
  expect(root.classList.contains("dark")).toBe(true)
  fireEvent.change(toggle, { target: { value: "light" } })
  expect(toggle.value).toBe("light")
  expect(root.classList.contains("light")).toBe(true)
})

it.each([
  ["default", "bg-primary"],
  ["secondary", "bg-secondary"],
  ["outline", "bg-transparent"],
  ["ghost", "bg-transparent"],
  ["accent", "bg-[var(--accent-soft)]"],
  ["ins", "bg-revision-ins-bg"],
  ["del", "bg-revision-del-bg"],
  ["comment", "bg-revision-comment-bg"],
  ["warning", "bg-status-warning-bg"],
  ["success", "bg-status-success-bg"],
  ["destructive", "bg-status-danger-bg"],
] as const)("renders the %s badge", (variant, background) => {
  render(<Badge variant={variant}>{variant}</Badge>)
  expect(screen.getByText(variant).classList.contains(background)).toBe(true)
})

it("applies underline and strikethrough semantics on revision badges", () => {
  render(
    <>
      <Badge variant="ins">新增</Badge>
      <Badge variant="del">删除</Badge>
      <Badge variant="comment">批注</Badge>
    </>,
  )
  expect(screen.getByText("新增").classList.contains("underline")).toBe(true)
  expect(screen.getByText("删除").classList.contains("line-through")).toBe(true)
  expect(screen.getByText("批注").classList.contains("text-revision-comment")).toBe(true)
})

it.each([
  ["default", "bg-card"],
  ["info", "bg-status-info-bg"],
  ["success", "bg-status-success-bg"],
  ["warning", "bg-status-warning-bg"],
  ["destructive", "bg-status-danger-bg"],
] as const)("renders the %s alert", (variant, background) => {
  render(<Alert variant={variant}>{variant}</Alert>)
  const alert = screen.getByRole("alert")
  expect(alert.textContent).toBe(variant)
  expect(alert.classList.contains(background)).toBe(true)
})

it("renders the optional jewel beside a monospace badge label", () => {
  const { rerender } = render(
    <Badge variant="ghost" mono dot="emerald">
      在线
    </Badge>,
  )
  const badge = screen.getByText("在线")
  expect(badge.classList.contains("font-mono")).toBe(true)
  expect(badge.querySelector('[data-slot="badge-dot"]')?.classList.contains("size-[5px]")).toBe(
    true,
  )
  rerender(<Badge>在线</Badge>)
  expect(badge.querySelector('[data-slot="badge-dot"]')).toBeNull()
})

it.each(["todo", "progress", "done", "warning", "blocked"] as const)(
  "renders a %s status ring",
  (state) => {
    const { container } = render(<StatusRing state={state} />)
    expect(container.querySelector('[data-slot="status-ring"]')?.getAttribute("data-state")).toBe(
      state,
    )
  },
)

it.each(["ArrowLeft", "Grid", "List", "MoreHorizontal"] as const)(
  "renders the %s geometric icon",
  (name) => {
    const Icon = Icons[name]
    const { container } = render(<Icon />)
    const svg = container.querySelector("svg")
    expect(svg?.getAttribute("viewBox")).toBe("0 0 16 16")
    expect(svg?.getAttribute("stroke-width")).toBe("1.35")
    expect(svg?.getAttribute("aria-hidden")).toBe("true")
    expect(svg?.querySelector("path, rect")).toBeTruthy()
  },
)

it.each([
  [0, 0, 0],
  [1, 10, 1],
  [4, 10, 2],
  [7, 10, 3],
  [9, 10, 4],
])("displays %i of %i concurrent jobs", (used, max, active) => {
  const { container } = render(<LoadBars used={used} max={max} />)
  const meter = container.querySelector('[data-slot="load-bars"]')
  expect(meter?.querySelectorAll("rect")).toHaveLength(4)
  expect(meter?.querySelectorAll('rect[fill-opacity="0.9"]')).toHaveLength(active)
})

it.each([
  [false, "w-[220px]"],
  [true, "w-[48px]"],
] as const)("frames the workbench when collapsed is %s", (collapsed, width) => {
  render(
    <SidebarLayout>
      <Sidebar collapsed={collapsed} />
      <SidebarInset />
    </SidebarLayout>,
  )
  const sidebar = screen.getByRole("complementary")
  const main = screen.getByRole("main")
  expect(sidebar.classList.contains(width)).toBe(true)
  expect(main.getAttribute("data-slot")).toBe("sidebar-inset")
  expect(main.classList.contains("md:my-2")).toBe(true)
  expect(main.classList.contains("md:mr-2")).toBe(true)
  expect(main.classList.contains("md:rounded-[10px]")).toBe(true)
  expect(main.parentElement).toBe(sidebar.parentElement)
  expect(main.parentElement?.getAttribute("data-slot")).toBe("sidebar-layout")
})

it("enforces DESIGN.md geometry for toolbars, icon slots, form controls and list rows", () => {
  const { container } = render(
    <div>
      <WorkbenchTopbar>顶栏</WorkbenchTopbar>
      <IconSlot>
        <Icons.Search />
      </IconSlot>
      <Button size="icon" aria-label="图标操作">
        <Icons.Doc />
      </Button>
      <Button>提交</Button>
      <Input aria-label="常规输入" />
      <ListGroupHeader>分组</ListGroupHeader>
      <ListRow>单行</ListRow>
      <ListRow twoLine>双行</ListRow>
    </div>,
  )
  expect(
    container.querySelector('[data-slot="workbench-topbar"]')?.classList.contains("h-11"),
  ).toBe(true)
  expect(container.querySelector('[data-slot="icon-slot"]')?.classList.contains("size-4")).toBe(
    true,
  )
  expect(screen.getByRole("button", { name: "图标操作" }).classList.contains("size-8")).toBe(true)
  expect(screen.getByRole("button", { name: "提交" }).classList.contains("h-9")).toBe(true)
  expect(screen.getByLabelText("常规输入").classList.contains("h-9")).toBe(true)
  expect(
    container.querySelector('[data-slot="list-group-header"]')?.classList.contains("min-h-7"),
  ).toBe(true)
  const rows = container.querySelectorAll('[data-slot="list-row"]')
  expect(rows[0]?.classList.contains("min-h-[38px]")).toBe(true)
  expect(rows[1]?.classList.contains("min-h-[48px]")).toBe(true)
})

it("preserves the wrapping geometry of the standalone SubToolbar primitive", () => {
  const { container } = render(<SubToolbar>次栏</SubToolbar>)
  const sub = container.querySelector('[data-slot="sub-toolbar"]')
  expect(sub?.classList.contains("min-h-[38px]")).toBe(true)
  expect(sub?.classList.contains("flex-wrap")).toBe(true)
})

it("declares DESIGN.md fonts, brand foreground tokens, natural tracking and reduced motion in globals.css", () => {
  const css = readFileSync(resolve(import.meta.dirname, "../src/styles/globals.css"), "utf8")
  expect(css).toContain('@import "@fontsource-variable/geist";')
  expect(css).toContain('@import "@fontsource-variable/geist-mono";')
  expect(css).toContain('@import "@fontsource-variable/noto-sans-sc";')
  expect(css).not.toContain('"Inter"')
  expect(css).not.toContain('"JetBrains Mono"')
  expect(css).not.toContain("letter-spacing: -0.011em")
  expect(css).toContain("font-size: 14px;")
  expect(css).toContain("--brand-foreground: #ffffff;")
  expect(css).toContain("--brand-foreground: #000000;")
  expect(css).toContain("--brand-foreground: #090a0c;")
  expect(css).toContain("prefers-reduced-motion: reduce")
})
