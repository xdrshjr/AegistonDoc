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
            className="rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg data-limited:hidden"
          >
            <Toast.Content>
              <Toast.Title className="font-medium" />
              <Toast.Description className="text-sm text-muted-foreground" />
            </Toast.Content>
            <Toast.Close className="mt-1 text-xs">关闭</Toast.Close>
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  )
}
