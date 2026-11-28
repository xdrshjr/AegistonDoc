// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { Alert } from "../src/components/alert"
import { Badge } from "../src/components/badge"
import { ThemeProvider, ThemeToggle, ThemeCycleButton } from "../src/components/theme-provider"

import { StatusRing, LoadBars } from "../src/components/icons"
import { SidebarLayout, Sidebar, SidebarInset } from "../src/components/sidebar"

const root = document.documentElement

afterEach(() => {
  cleanup()
  root.classList.remove("dark", "light")
  delete root.dataset.app
  localStorage.clear()
  vi.unstubAllGlobals()
})

it.each(["collab", "kb"] as const)("defaults the %s workbench to dark", (app) => {
  render(
    <ThemeProvider app={app}>
      <ThemeToggle />
    </ThemeProvider>,
  )
  expect(root.dataset.app).toBe(app)
  expect(root.classList.contains("light")).toBe(false)
  expect(root.classList.contains("dark")).toBe(true)
})

it("cycles dark and light, persists the choice and ignores the unmodified d key", () => {
  const shell = (
    <ThemeProvider app="kb">
      <ThemeCycleButton />
    </ThemeProvider>
  )
  const view = render(shell)
  fireEvent.click(screen.getByRole("button", { name: "切换至亮色" }))
  expect(root.classList.contains("light")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("light")
  fireEvent.keyDown(document.body, { key: "d" })
  expect(root.classList.contains("light")).toBe(true)
  view.unmount()
  root.classList.remove("light")
  render(shell)
  expect(root.classList.contains("light")).toBe(true)
  fireEvent.click(screen.getByRole("button", { name: "切换至暗色" }))
  expect(root.classList.contains("dark")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("dark")
})

it("tracks system changes only while the explicit system option is selected", () => {
  const media = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media),
  )
  render(
    <ThemeProvider>
      <ThemeToggle />
    </ThemeProvider>,
  )
  const toggle = screen.getByRole("combobox", { name: "界面主题" })
  fireEvent.change(toggle, { target: { value: "system" } })
  expect(root.classList.contains("dark")).toBe(true)
  expect(localStorage.getItem("theme")).toBe("system")
  media.matches = false
  act(() => {
    media.dispatchEvent(new Event("change"))
  })
  expect(root.classList.contains("light")).toBe(true)
  fireEvent.change(toggle, { target: { value: "light" } })
  media.matches = true
  act(() => {
    media.dispatchEvent(new Event("change"))
  })
  expect(root.classList.contains("dark")).toBe(false)
  expect(localStorage.getItem("theme")).toBe("light")
})

it.each([
  ["default", "bg-primary"],
  ["secondary", "bg-secondary"],
  ["outline", "bg-transparent"],
  ["ghost", "bg-transparent"],
  ["accent", "bg-[var(--accent-soft)]"],
  ["ins", "bg-revision-ins-bg"],
  ["del", "bg-revision-del-bg"],
  ["warning", "bg-status-warning-bg"],
  ["success", "bg-status-success-bg"],
  ["destructive", "bg-status-danger-bg"],
] as const)("renders the %s badge", (variant, background) => {
  render(<Badge variant={variant}>{variant}</Badge>)
  expect(screen.getByText(variant).classList.contains(background)).toBe(true)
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
  expect(main.parentElement).toBe(sidebar.parentElement)
  expect(main.parentElement?.getAttribute("data-slot")).toBe("sidebar-layout")
})
