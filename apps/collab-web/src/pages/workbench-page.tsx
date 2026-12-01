import { useEffect, useState } from "react"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import { Action, Modal, QueryStatus } from "@workspace/ui/phase2/common"
import { DocumentWorkspace } from "../components/document-workspace"
import { LibraryPane, useWorkspaceDocuments } from "../components/library-pane"
import { ThreadPicker, useDocumentThreads } from "../components/thread-picker"
import { readSession, useWorkspaceOptions, writeSession } from "../lib/collab-api"
import "../workbench.css"

function Workspace({ id, userId, writable }: { id: string; userId: string; writable: boolean }) {
  const options = useWorkspaceOptions(id)
  const key = `collab-workbench:${userId}:${id}`
  const [docId, setDocId] = useState(() => readSession(key))
  const [threadSelection, setThreadSelection] = useState<{ docId: string; threadId: string }>()
  const [dirty, setDirty] = useState(false)
  const [switchTo, setSwitchTo] = useState<string>()
  const documents = useWorkspaceDocuments(options)
  const selected =
    documents.data?.find((doc) => doc.id === docId) ??
    documents.data?.find((doc) => doc.doc_kind === "document") ??
    documents.data?.[0]
  if (selected && selected.id !== docId) setDocId(selected.id)
  const threads = useDocumentThreads(options, selected?.id)
  const activeDocId = selected?.id
  const rememberedThread =
    threadSelection?.docId === activeDocId
      ? threadSelection?.threadId
      : readSession(`${key}:thread:${activeDocId}`)
  const thread = threads.data?.find((item) => item.id === rememberedThread) ?? threads.data?.[0]

  useEffect(() => {
    if (activeDocId) writeSession(key, activeDocId)
  }, [key, activeDocId])

  useEffect(() => {
    if (activeDocId && thread?.id) writeSession(`${key}:thread:${activeDocId}`, thread.id)
  }, [key, activeDocId, thread?.id])

  function selectDocument(next: string) {
    if (next === selected?.id) return
    if (dirty) setSwitchTo(next)
    else setDocId(next)
  }

  return (
    <div
      className="collab-workbench relative grid h-full min-h-[32rem] text-sm"
      aria-label="协同编纂工作台"
    >
      <LibraryPane
        options={options}
        documents={documents}
        selected={selected}
        writable={writable}
        select={selectDocument}
      >
        {selected && (
          <ThreadPicker
            key={selected.id}
            options={options}
            docId={selected.id}
            threads={threads}
            threadId={thread?.id}
            writable={writable}
            select={(threadId) => {
              writeSession(`${key}:thread:${selected.id}`, threadId)
              setThreadSelection({ docId: selected.id, threadId })
            }}
          />
        )}
      </LibraryPane>
      {selected ? (
        <DocumentWorkspace
          key={selected.id}
          document={selected}
          threadId={thread?.id}
          options={options}
          writable={writable}
          onDirty={setDirty}
        />
      ) : (
        <QueryStatus
          pending={false}
          error={null}
          empty
          emptyMessage={documents.isSuccess ? "选择文档或模板开始编纂" : "等待空间文档加载"}
        />
      )}
      {switchTo && (
        <Modal
          title="切换文档"
          description="当前文档有未保存的更改或正在处理的操作。切换会关闭当前编辑器。"
          close={() => setSwitchTo(undefined)}
        >
          <div className="flex gap-2">
            <Button
              onClick={() => {
                setDirty(false)
                setDocId(switchTo)
                setSwitchTo(undefined)
              }}
            >
              确认切换
            </Button>
            <Action onClick={() => setSwitchTo(undefined)}>继续编辑</Action>
          </div>
        </Modal>
      )}
    </div>
  )
}

export default function WorkbenchPage() {
  const { store } = useAuthClient()
  const workspaceId = store((state) => state.currentWorkspaceId)
  const user = store((state) => state.user)
  const workspace = user?.workspaces?.find((space) => space.id === workspaceId)
  if (!workspace || !user)
    return <QueryStatus pending={false} error={null} empty emptyMessage="请选择工作空间" />
  return (
    <Workspace
      key={`${user.id}:${workspace.id}:${workspace.ws_role}`}
      id={workspace.id}
      userId={user.id}
      writable={workspace.ws_role === "ws_owner" || workspace.ws_role === "ws_editor"}
    />
  )
}
