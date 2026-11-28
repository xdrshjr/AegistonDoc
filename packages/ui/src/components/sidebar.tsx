import type { ComponentProps } from "react"
import { cn } from "cn"

export function SidebarLayout({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-layout"
      className={cn("flex h-dvh w-full overflow-hidden bg-background text-foreground", className)}
      {...props}
    />
  )
}

export function Sidebar({
  className,
  collapsed = false,
  ...props
}: ComponentProps<"aside"> & { collapsed?: boolean }) {
  return (
    <aside
      data-slot="sidebar"
      className={cn(
        "flex shrink-0 flex-col justify-between py-2.5 pl-2.5 pr-1.5 transition-[width] duration-150",
        collapsed ? "w-[48px]" : "w-[220px]",
        className,
      )}
      {...props}
    />
  )
}

export function SidebarNav({ className, ...props }: ComponentProps<"nav">) {
  return (
    <nav
      data-slot="sidebar-nav"
      className={cn("flex-1 space-y-4 overflow-y-auto py-1", className)}
      {...props}
    />
  )
}

export function SidebarInset({ className, ...props }: ComponentProps<"main">) {
  return (
    <main
      data-slot="sidebar-inset"
      className={cn(
        "my-[6px] mr-[6px] flex min-w-0 flex-1 flex-col overflow-hidden rounded-[9px] border border-border bg-card text-card-foreground shadow-[var(--shadow-panel)]",
        className,
      )}
      {...props}
    />
  )
}

export function SidebarHeader({ className, ...props }: ComponentProps<"header">) {
  return (
    <header
      data-slot="sidebar-header"
      className={cn("flex items-center justify-between gap-2 px-1 pb-2", className)}
      {...props}
    />
  )
}

export function SidebarFooter({ className, ...props }: ComponentProps<"footer">) {
  return (
    <footer
      data-slot="sidebar-footer"
      className={cn(
        "mt-auto flex items-center justify-between gap-2 border-t border-sidebar-border px-1.5 pt-2",
        className,
      )}
      {...props}
    />
  )
}

export function SidebarItem({ className, ...props }: ComponentProps<"a">) {
  return (
    <a
      data-slot="sidebar-item"
      className={cn(
        "flex h-7 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-[12.5px] font-medium text-sidebar-foreground transition-colors hover:bg-[var(--bg-hover)] hover:text-foreground focus-visible:outline-sidebar-ring aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-sidebar-accent-foreground",
        className,
      )}
      {...props}
    />
  )
}

export function AppBrandBadge({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="app-brand-badge"
      className={cn(
        "inline-flex size-[18px] shrink-0 items-center justify-center rounded-[4.5px] bg-primary font-mono text-[10px] font-semibold text-primary-foreground",
        className,
      )}
      {...props}
    />
  )
}

export function SidebarGroup({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="sidebar-group" className={cn("space-y-0.5", className)} {...props} />
}

export function SidebarGroupLabel({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group-label"
      className={cn("px-2 pb-1 text-[11px] font-medium text-[var(--fg-tertiary)]", className)}
      {...props}
    />
  )
}

export function WorkbenchTopbar({ className, ...props }: ComponentProps<"header">) {
  return (
    <header
      data-slot="workbench-topbar"
      className={cn(
        "flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border px-4",
        className,
      )}
      {...props}
    />
  )
}

export function SubToolbar({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sub-toolbar"
      className={cn(
        "flex h-[38px] shrink-0 items-center justify-between gap-3 border-b border-border px-5",
        className,
      )}
      {...props}
    />
  )
}
