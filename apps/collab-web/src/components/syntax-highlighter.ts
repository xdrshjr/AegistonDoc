import {
  createHighlighter,
  bundledLanguages,
  bundledLanguagesInfo,
  type BundledLanguage,
} from "shiki"
import { createJavaScriptRegexEngine } from "shiki/engine/javascript"

const highlighter = createHighlighter({
  themes: ["github-light", "github-dark"],
  langs: [],
  engine: createJavaScriptRegexEngine(),
})
const languages = new Map(
  bundledLanguagesInfo.flatMap(({ id, aliases = [] }) =>
    [id, ...aliases].map((name) => [name, id] as const),
  ),
)
const loading = new Map<BundledLanguage, Promise<void>>()

export async function highlightCode(code: string, language: string) {
  const id = languages.get(language.toLowerCase())
  if (!id || !(id in bundledLanguages)) return null
  const lang = id as BundledLanguage
  const engine = await highlighter
  let grammar = loading.get(lang)
  if (!grammar) {
    grammar = engine.loadLanguage(lang)
    loading.set(lang, grammar)
  }
  await grammar
  return engine.codeToHtml(code, {
    lang,
    themes: { light: "github-light", dark: "github-dark" },
  })
}
