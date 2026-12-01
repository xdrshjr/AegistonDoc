import { createContext, useContext, type ComponentProps, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "cn"

export function SidebarLayout({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-layout"
      className={cn(
        "relative flex h-dvh w-full overflow-hidden bg-background text-foreground",
        className,
      )}
      {...props}
    />
  )
}

export function Sidebar({
  className,
  collapsed = false,
  mobileOpen,
  ...props
}: ComponentProps<"aside"> & { collapsed?: boolean; mobileOpen?: boolean }) {
  return (
    <aside
      data-slot="sidebar"
      data-mobile-open={mobileOpen ? "true" : undefined}
      className={cn(
        "flex shrink-0 flex-col justify-between bg-sidebar py-2 pl-2 pr-1.5 transition-[width] duration-150",
        collapsed ? "w-[48px]" : "w-[220px]",
        mobileOpen === true &&
          "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-[220px] max-md:border-r max-md:border-border max-md:shadow-[var(--shadow-modal)]",
        mobileOpen === false && "max-md:hidden",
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
        "m-0 flex min-w-0 flex-1 flex-col overflow-hidden rounded-none border-0 bg-card text-card-foreground md:my-2 md:mr-2 md:rounded-[10px] md:border md:border-border",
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
        "flex h-8 w-full items-center justify-between gap-2 rounded-[6px] px-2 text-[13px] leading-[20px] font-medium text-sidebar-foreground outline-none transition-colors hover:bg-[var(--bg-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring/50 aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-sidebar-accent-foreground",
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
        "inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] bg-primary font-mono text-[11px] font-semibold text-primary-foreground",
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
      className={cn(
        "px-2 pb-1 text-[12px] leading-[18px] font-medium text-[var(--fg-secondary)]",
        className,
      )}
      {...props}
    />
  )
}

export function WorkbenchTopbar({ className, ...props }: ComponentProps<"header">) {
  return (
    <header
      data-slot="workbench-topbar"
      className={cn(
        "flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4 text-[13px] leading-[20px]",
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
        "flex min-h-[38px] shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-1 text-[13px] leading-[20px]",
        className,
      )}
      {...props}
    />
  )
}

export const TopbarSlotsContext = createContext<{
  leading: HTMLDivElement | null
  actions: HTMLDivElement | null
} | null>(null)

export function TopbarContent({ leading, actions }: { leading?: ReactNode; actions?: ReactNode }) {
  const slots = useContext(TopbarSlotsContext)
  return (
    <>
      {leading &&
        slots?.leading &&
        createPortal(
          <div data-slot="topbar-content" className="flex h-full items-center gap-2">
            <span aria-hidden className="h-4 w-px shrink-0 bg-[var(--line-control)]" />
            {leading}
          </div>,
          slots.leading,
        )}
      {actions &&
        slots?.actions &&
        createPortal(
          <div data-slot="topbar-content" className="flex items-center gap-2">
            {actions}
          </div>,
          slots.actions,
        )}
    </>
  )
}
