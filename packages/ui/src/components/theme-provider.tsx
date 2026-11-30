import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react"

import { Icons, IconSlot } from "./icons"
import { Button } from "./button"

type Theme = "light" | "dark" | "system"
type ThemeProviderProps = {
  children: ReactNode
  app?: "collab" | "kb"
  defaultTheme?: Theme
  storageKey?: string
}

function isTheme(value: string | null): value is Theme {
  return value === "light" || value === "dark" || value === "system"
}

const ThemeContext = createContext<{
  theme: Theme
  dark: boolean
  setTheme: (theme: Theme) => void
} | null>(null)

export function ThemeProvider({
  children,
  app,
  defaultTheme = "dark",
  storageKey = "theme",
}: ThemeProviderProps) {
  const [theme, updateTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem(storageKey)
    return isTheme(saved) ? saved : defaultTheme
  })

  const [dark, setDark] = useState(theme === "dark")

  useLayoutEffect(() => {
    const root = document.documentElement
    if (app) root.dataset.app = app
    const media = theme === "system" ? window.matchMedia("(prefers-color-scheme: dark)") : null
    function apply() {
      const dark = theme === "dark" || media?.matches === true
      setDark(dark)
      root.classList.toggle("dark", dark)
      root.classList.toggle("light", !dark)
    }
    apply()
    media?.addEventListener("change", apply)
    return () => media?.removeEventListener("change", apply)
  }, [app, theme])

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.storageArea === localStorage && (event.key === storageKey || event.key === null)) {
        updateTheme(isTheme(event.newValue) ? event.newValue : defaultTheme)
      }
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [storageKey, defaultTheme])

  function setTheme(next: Theme) {
    localStorage.setItem(storageKey, next)
    updateTheme(next)
  }
  return <ThemeContext.Provider value={{ theme, dark, setTheme }}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context) throw new Error("useTheme must be used within a ThemeProvider")
  return context
}

export function ThemeToggle() {
  const { theme, setTheme } = useTheme()
  return (
    <select
      aria-label="界面主题"
      value={theme}
      onChange={(event) => {
        if (isTheme(event.target.value)) setTheme(event.target.value)
      }}
      className="h-8 rounded-[6px] border border-input bg-[var(--bg-subtle)] px-2.5 text-[13px] leading-[20px] font-medium text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <option value="light">亮色</option>
      <option value="dark">暗色</option>
      <option value="system">跟随系统</option>
    </select>
  )
}

export function ThemeCycleButton() {
  const { dark, setTheme } = useTheme()
  const label = dark ? "切换至亮色" : "切换至暗色"
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={() => setTheme(dark ? "light" : "dark")}
    >
      <IconSlot>{dark ? <Icons.Sun /> : <Icons.Moon />}</IconSlot>
    </Button>
  )
}
