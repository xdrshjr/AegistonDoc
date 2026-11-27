import type { ComponentProps } from "react"
import { cn } from "cn"

export function SidebarLayout({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="sidebar-layout" className={cn("flex min-h-dvh", className)} {...props} />
}

export function Sidebar({ className, ...props }: ComponentProps<"aside">) {
  return (
    <aside
      data-slot="sidebar"
      className={cn(
        "flex w-60 shrink-0 flex-col border-e bg-sidebar text-sidebar-foreground",
        className,
      )}
      {...props}
    />
  )
}

export function SidebarNav({ className, ...props }: ComponentProps<"nav">) {
  return <nav data-slot="sidebar-nav" className={cn("grid gap-1 p-3", className)} {...props} />
}

export function SidebarInset({ className, ...props }: ComponentProps<"main">) {
  return <main data-slot="sidebar-inset" className={cn("min-w-0 flex-1", className)} {...props} />
}
