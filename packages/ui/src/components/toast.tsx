import { Toast } from "@base-ui/react/toast"

export const useToast = Toast.useToastManager

export function ToastProvider({ children, ...props }: Toast.Provider.Props) {
  return (
    <Toast.Provider {...props}>
      {children}
      <Toaster />
    </Toast.Provider>
  )
}

function Toaster() {
  const { toasts } = useToast()
  return (
    <Toast.Portal>
      <Toast.Viewport className="fixed bottom-4 end-4 z-50 grid w-80 max-w-[90vw] gap-2">
        {toasts.map((toast) => (
          <Toast.Root
            key={toast.id}
            toast={toast}
            className="rounded-[8px] border border-border bg-popover px-4 py-3 text-[13px] leading-[20px] text-popover-foreground shadow-[var(--shadow-modal)] data-limited:hidden"
          >
            <Toast.Content className="grid gap-1">
              <Toast.Title className="font-medium text-foreground" />
              <Toast.Description className="text-[12px] leading-[18px] text-muted-foreground" />
            </Toast.Content>
            <div className="mt-2 flex items-center justify-end gap-2">
              {toast.actionProps && (
                <Toast.Action className="inline-flex h-7 items-center rounded-[6px] border border-[var(--line-control)] bg-[var(--bg-subtle)] px-2 text-[12px] font-medium text-foreground outline-none transition-colors hover:bg-[var(--bg-hover)] focus-visible:ring-2 focus-visible:ring-ring/40" />
              )}
              <Toast.Close className="inline-flex h-7 items-center rounded-[6px] px-2 text-[12px] font-medium text-muted-foreground outline-none transition-colors hover:bg-[var(--bg-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
                关闭
              </Toast.Close>
            </div>
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  )
}
