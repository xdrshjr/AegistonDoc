import { useEffect, useEffectEvent, useState } from "react"
import { zhCN } from "@docx-editor.dev/i18n"
import {
  definePopup,
  DocxEditor,
  type DocxEditorPopups,
  LocaleProvider,
  useDocxEditor,
} from "@docx-editor.dev/react"
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor"
import { ensureEditableDocx, type DocxBytes } from "@workspace/docx-agent-bridge"
import { useTheme } from "@workspace/ui/components/theme-provider"
import { editorModules } from "../lib/editor-review-module"
import "@docx-editor.dev/react/styles.css"
import "../workbench.css"

const popups: DocxEditorPopups = {
  hyperlink: definePopup(DocxEditor.HyperLink),
  contentControl: definePopup(DocxEditor.ContentControl),
  equation: definePopup(DocxEditor.Equation),
  contextMenu: definePopup(DocxEditor.ContextMenu),
}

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
  editingMode = "edit",
  connect,
  onChange,
}: {
  source: ArrayBuffer | "blank"
  author?: string
  readOnly: boolean
  editingMode?: "edit" | "suggesting"
  connect: (editor: DocxEditorInstance | null) => void
  onChange: () => void
}) {
  const { dark } = useTheme()
  const Toolbar = DocxEditor.Toolbar
  const [repair, setRepair] = useState<{ source: ArrayBuffer; bytes: DocxBytes }>()
  const document = repair?.source === source ? repair.bytes : source
  const [readyDocument, setReadyDocument] = useState<typeof document>()
  const ready = readyDocument === document
  const [failed, setFailed] = useState(false)
  return (
    <LocaleProvider i18n={zhCN}>
      <div className="collab-docx min-h-0 flex-1 overflow-hidden">
        <DocxEditor.Root
          document={document}
          modules={editorModules}
          reviewDisplayMode="all-markup"
          mode={readOnly ? "view" : editingMode}
          popups={popups}
          colorMode={dark ? "dark" : "light"}
          author={author}
          locale="zh-CN"
          onReady={(editor) => {
            if (
              source !== "blank" &&
              document === source &&
              (editor as DocxEditorInstance).surface?.session.editable === false
            ) {
              const bytes = ensureEditableDocx(source)
              if (bytes !== source) {
                setRepair({ source, bytes })
                return
              }
            }
            setFailed(false)
            setReadyDocument(document)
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
          <DocxEditor.ColorByChangeType />
          {!readOnly && (
            <div className="collab-docx-dock">
              <Toolbar className="collab-docx-toolbar" preset overflow>
                <Toolbar.Zoom hidden />
                <Toolbar.EditingMode hidden />
                <Toolbar.Comments hidden />
              </Toolbar>
            </div>
          )}
          <DocxEditor.FontNotice />
          <div className="collab-docx-workspace">
            <DocxEditor.Navigation className="collab-docx-nav" />
            <DocxEditor.Viewport className="collab-docx-viewport">
              <DocxEditor.HeaderFooterChrome />
              <DocxEditor.NotesChrome />
              <div className="collab-docx-stage">
                <DocxEditor.Content />
              </div>
            </DocxEditor.Viewport>
            <DocxEditor.PageNumber className="collab-docx-pagenum" />
            <Toolbar preset={false} className="collab-docx-zoombar">
              <Toolbar.Zoom />
            </Toolbar>
            {!failed && <DocxEditor.Loading overlay />}
          </div>
          {ready && <ConnectEditor connect={connect} />}
          {failed && (
            <p role="alert" className="p-4">
              无法打开 DOCX 文档。
            </p>
          )}
        </DocxEditor.Root>
      </div>
    </LocaleProvider>
  )
}
