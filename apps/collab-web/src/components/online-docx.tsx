import { useEffect, useEffectEvent, useMemo, useState } from "react"
import { DocxEditor, useDocxEditor } from "@docx-editor.dev/react"
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { useTheme } from "@workspace/ui/components/theme-provider"
import { ensureEditableDocx } from "../lib/editable-docx"
import { editorModules } from "../lib/editor-review-module"
import "@docx-editor.dev/react/styles.css"
import "../workbench.css"

function ConnectEditor({ connect }: { connect: (editor: DocxEditorInstance | null) => void }) {
  const editor = useDocxEditor()
  const publish = useEffectEvent(connect)
  useEffect(() => {
    publish(editor)
    return () => publish(null)
  }, [editor])
  return null
}

export default function OnlineDocx({
  source,
  author,
  readOnly,
  connect,
  onChange,
}: {
  source: ArrayBuffer | "blank"
  author?: string
  readOnly: boolean
  connect: (editor: DocxEditorInstance | null) => void
  onChange: () => void
}) {
  const { dark } = useTheme()
  const Toolbar = DocxEditor.Toolbar
  const document = useMemo(
    () => (source === "blank" ? source : ensureEditableDocx(source)),
    [source],
  )
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className="collab-docx min-h-0 flex-1 overflow-hidden">
      <DocxEditor.Root
        document={document}
        modules={editorModules}
        reviewDisplayMode="all-markup"
        mode={readOnly ? "view" : "edit"}
        colorMode={dark ? "dark" : "light"}
        author={author}
        locale="zh-CN"
        onReady={() => {
          setFailed(false)
          setReady(true)
        }}
        onChange={() => {
          if (ready) onChange()
        }}
      >
        <DocxEditor.OpenFailure
          actions={() => {
            return (
              <DocxEditor.OpenFailure.Action onClick={() => setFailed(true)}>
                返回
              </DocxEditor.OpenFailure.Action>
            )
          }}
        />
        {!failed && <DocxEditor.Loading overlay />}
        <DocxEditor.ColorByChangeType />
        {!readOnly && (
          <Toolbar preset={false}>
            <Toolbar.Undo />
            <Toolbar.Redo />
            <Toolbar.Separator />
            <Toolbar.StylePicker />
            <Toolbar.Bold />
            <Toolbar.Italic />
            <Toolbar.Underline />
            <Toolbar.BulletList />
            <Toolbar.NumberedList />
            <Toolbar.TableInsert />
          </Toolbar>
        )}
        <DocxEditor.Viewport className="collab-docx-viewport">
          <DocxEditor.Content />
        </DocxEditor.Viewport>
        {ready && <ConnectEditor connect={connect} />}
        {failed && (
          <p role="alert" className="p-4">
            无法打开 DOCX 文档。
          </p>
        )}
      </DocxEditor.Root>
    </div>
  )
}
