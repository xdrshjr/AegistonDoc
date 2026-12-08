// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react"
import { expect, it } from "vitest"
import { Icons } from "../src/components/icons"
import { WorkbenchApp, type WorkbenchExtraRoute } from "../src/workbench/app"
import { mount, session } from "./workbench-harness"

const routes: WorkbenchExtraRoute[] = [
  { path: "/workbench", label: "文档工作台", icon: Icons.Doc, element: <p>工作台首页</p> },
  {
    path: "/workbench/documents/:docId",
    label: "文档编辑",
    icon: Icons.Doc,
    hidden: true,
    allowSysRoles: ["researcher"],
    element: <p>文档编辑内容</p>,
  },
]
const documentPath = "/workbench/documents/doc-1"

function mountWorkbench(path: string, extraRoutes = routes, initial = session("researcher")) {
  mount(
    <WorkbenchApp domain="collab" extraRoutes={extraRoutes} />,
    "collab",
    path,
    () => initial.user,
    initial,
  )
}

it("opens hidden routes directly without adding them to navigation or quick jump", async () => {
  mountWorkbench(documentPath)

  expect(await screen.findByText("文档编辑内容")).toBeTruthy()
  const nav = within(screen.getByRole("navigation"))
  expect(nav.getByRole("link", { name: "文档工作台" }).getAttribute("aria-current")).toBe("page")
  expect(nav.getByRole("link", { name: "工作台" }).hasAttribute("aria-current")).toBe(false)
  expect(nav.queryByRole("link", { name: "文档编辑" })).toBeNull()

  const main = within(screen.getByRole("main"))
  expect(main.getByRole("heading", { level: 1 }).textContent).toBe("文档工作台")
  expect(main.getByText("工作台")).toBeTruthy()

  fireEvent.keyDown(window, { key: "k", metaKey: true })
  const quickJump = within(await screen.findByRole("dialog", { name: "快速跳转 (⌘K)" }))
  expect(quickJump.getByRole("button", { name: "文档工作台" })).toBeTruthy()
  expect(quickJump.queryByRole("button", { name: "文档编辑" })).toBeNull()
})

it("uses 工作台 once in the home topbar", async () => {
  mountWorkbench("/")
  const main = within(screen.getByRole("main"))
  expect(await main.findByRole("heading", { name: "工作台", level: 1 })).toBeTruthy()
  expect(main.getAllByText("工作台", { exact: true })).toHaveLength(1)
  expect(screen.getByRole("link", { name: "工作台" }).getAttribute("aria-current")).toBe("page")
})

it("applies system role guards to hidden routes", async () => {
  mountWorkbench(documentPath, routes, session("auditor"))

  expect(await screen.findByText("403 无访问权限")).toBeTruthy()
  expect(screen.queryByText("文档编辑内容")).toBeNull()
})

it.each(["/workbench/documents", documentPath])(
  "uses the most specific title for %s",
  async (path) => {
    mountWorkbench(path, [
      ...routes,
      {
        path: "/workbench/documents",
        label: "文档目录",
        icon: Icons.Doc,
        element: <p>文档目录内容</p>,
      },
    ])

    expect(await screen.findByRole("heading", { name: "文档目录", level: 1 })).toBeTruthy()
  },
)
