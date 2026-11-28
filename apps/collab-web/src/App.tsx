import { useState } from "react"
import { Button } from "@workspace/ui/components/button"
import { Icons } from "@workspace/ui/components/icons"
import {
  SidebarLayout,
  Sidebar,
  SidebarHeader,
  SidebarInset,
  WorkbenchTopbar,
  AppBrandBadge,
} from "@workspace/ui/components/sidebar"
import { ThemeCycleButton } from "@workspace/ui/components/theme-provider"

export function App() {
  const [collapsed, setCollapsed] = useState(false)
  return (
    <SidebarLayout>
      <Sidebar collapsed={collapsed} id="workspace-sidebar" aria-label="生成式智能学术人机协作系统">
        <SidebarHeader className="justify-start">
          <AppBrandBadge>C</AppBrandBadge>
          {!collapsed && <span className="truncate font-medium">生成式智能学术人机协作系统</span>}
        </SidebarHeader>
      </Sidebar>
      <SidebarInset>
        <WorkbenchTopbar>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              aria-label={collapsed ? "展开侧栏" : "折叠侧栏"}
              aria-expanded={!collapsed}
              aria-controls="workspace-sidebar"
              onClick={() => setCollapsed(!collapsed)}
            >
              <Icons.Sidebar />
            </Button>
            <h1 className="text-[12.5px] font-medium">工作台</h1>
          </div>
          <ThemeCycleButton />
        </WorkbenchTopbar>
      </SidebarInset>
    </SidebarLayout>
  )
}
