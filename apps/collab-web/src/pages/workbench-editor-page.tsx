import { useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useNavigate, useParams } from "react-router"
import { getDocument } from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Icons } from "@workspace/ui/components/icons"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { Action, Modal, QueryStatus } from "@workspace/ui/phase2/common"
import { MemoryDialog } from "../components/document-dialogs"
import { DocumentWorkspace } from "../components/document-workspace"
import { ThreadPicker, useDocumentThreads } from "../components/thread-picker"
import {
  documentDetailKey,
  documentOptions,
  readSession,
  useWorkspaceDocuments,
  useWorkspaceMemories,
  useWorkspaceOptions,
  writeSession,
} from "../lib/collab-api"
import "../workbench.css"

const libraryPath = "/workbench"

function WorkspaceEditor({
  workspaceId,
  userId,
  docId,
  writable,
}: {
  workspaceId: string
  userId: string
  docId: string
  writable: boolean
}) {
  const navigate = useNavigate()
  const options = useWorkspaceOptions(workspaceId)
  const documents = useWorkspaceDocuments(options)
  const listedDocument = documents.data?.find((item) => item.id === docId)
  const fetchDetail = documents.isSuccess && !listedDocument
  const detail = useQuery({
    queryKey: documentDetailKey(workspaceId, docId),
    queryFn: async ({ signal }) =>
      (await getDocument({ ...documentOptions(options, docId), signal })).data,
    enabled: fetchDetail,
    retry: false,
  })
  const selected = listedDocument ?? detail.data
  const memories = useWorkspaceMemories(options)
  const memoryPaths = new Set([
    "/outline.md",
    "/glossary.md",
    ...(memories.data ?? []).map((file) => file.path),
  ])
  const [memoryPath, setMemoryPath] = useState<string>()
  const [dirty, setDirty] = useState(false)
  const [destination, setDestination] = useState<string>()
  const threadKey = `collab-workbench:${userId}:${workspaceId}:thread:${docId}`
  const threads = useDocumentThreads(options, selected?.id)
  const [rememberedThread, setRememberedThread] = useState(() => readSession(threadKey))
  const threadId = (threads.data?.find((item) => item.id === rememberedThread) ?? threads.data?.[0])
    ?.id

  useEffect(() => {
    if (threadId) writeSession(threadKey, threadId)
  }, [threadKey, threadId])

  function leave(path: string) {
    if (dirty) setDestination(path)
    else void navigate(path)
  }

  const back = (
    <Action size="sm" aria-label="返回文档库" onClick={() => leave(libraryPath)}>
      <Icons.ArrowLeft />
      返回文档库
    </Action>
  )

  return (
    <div
      className="collab-editor-shell relative grid h-full min-h-[32rem] text-sm"
      aria-label="文章编纂"
    >
      {selected ? (
        <>
          <TopbarContent
            leading={
              <>
                {back}
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Action size="sm" />} aria-label="切换文档">
                    <span className="max-w-40 truncate sm:max-w-64">{selected.title}</span>
                    <Icons.ChevronDown />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    {(documents.data ?? [])
                      .filter((item) => item.status !== "archived")
                      .map((item) => (
                        <DropdownMenuItem
                          key={item.id}
                          aria-current={item.id === selected.id ? "page" : undefined}
                          onClick={() => {
                            if (item.id !== selected.id)
                              leave(`${libraryPath}/documents/${item.id}`)
                          }}
                        >
                          {item.title}
                        </DropdownMenuItem>
                      ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            }
          />
          <DocumentWorkspace
            document={selected}
            threadId={threadId}
            options={options}
            writable={writable}
            onDirty={setDirty}
            topbarActions={
              <DropdownMenu>
                <DropdownMenuTrigger render={<Action size="sm" />}>
                  <Icons.Doc />
                  空间记忆
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  {[...memoryPaths].map((path) => (
                    <DropdownMenuItem
                      key={path}
                      className="font-mono"
                      onClick={() => setMemoryPath(path)}
                    >
                      {path}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            }
            threadPicker={
              <ThreadPicker
                options={options}
                docId={selected.id}
                threads={threads}
                threadId={threadId}
                writable={writable}
                select={(next) => {
                  writeSession(threadKey, next)
                  setRememberedThread(next)
                }}
              />
            }
          />
        </>
      ) : (
        <div className="self-start">
          <QueryStatus
            pending={documents.isPending || (fetchDetail && detail.isPending)}
            error={null}
            empty
            emptyMessage="无法打开文档。文档可能已删除，或当前工作空间无权访问。"
            emptyAction={back}
          />
        </div>
      )}
      {memoryPath && (
        <MemoryDialog
          path={memoryPath}
          options={options}
          writable={writable}
          close={() => setMemoryPath(undefined)}
        />
      )}
      {destination && (
        <Modal
          title="离开当前文档"
          description="当前文档有未保存的更改，或有操作正在进行。离开会关闭编辑器。"
          close={() => setDestination(undefined)}
        >
          <div className="flex gap-2">
            <Button onClick={() => void navigate(destination)}>确认离开</Button>
            <Action onClick={() => setDestination(undefined)}>继续编辑</Action>
          </div>
        </Modal>
      )}
    </div>
  )
}

export default function WorkbenchEditorPage() {
  const { docId } = useParams()
  const navigate = useNavigate()
  const { store } = useAuthClient()
  const workspaceId = store((state) => state.currentWorkspaceId)
  const user = store((state) => state.user)
  const workspace = user?.workspaces?.find((space) => space.id === workspaceId)
  const [initialWorkspaceId, setInitialWorkspaceId] = useState(workspaceId)
  if (initialWorkspaceId === null && workspaceId !== null) setInitialWorkspaceId(workspaceId)
  const workspaceChanged = initialWorkspaceId !== null && workspaceId !== initialWorkspaceId

  useEffect(() => {
    if (workspaceChanged) void navigate(libraryPath, { replace: true })
  }, [navigate, workspaceChanged])

  if (workspaceChanged) return null
  if (!workspace || !user || !docId)
    return <QueryStatus pending={false} error={null} empty emptyMessage="请选择工作空间" />

  return (
    <WorkspaceEditor
      key={`${user.id}:${workspace.id}:${workspace.ws_role}:${docId}`}
      workspaceId={workspace.id}
      userId={user.id}
      docId={docId}
      writable={workspace.ws_role === "ws_owner" || workspace.ws_role === "ws_editor"}
    />
  )
}
