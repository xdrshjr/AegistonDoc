import { useState, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router"
import { updateDocument, type DocumentInfo } from "@workspace/api-client/collab"
import { useAuthClient } from "@workspace/ui/auth"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Icons } from "@workspace/ui/components/icons"
import { Input } from "@workspace/ui/components/input"
import { TopbarContent } from "@workspace/ui/components/sidebar"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@workspace/ui/components/tabs"
import {
  Action,
  Chip,
  Feedback,
  QueryStatus,
  Select,
  useAction,
} from "@workspace/ui/workbench/common"
import { DocumentCard, DocumentListTable, type DocumentActions } from "../components/document-card"
import {
  CreateDocumentDialog,
  DeleteDialog,
  MemoryDialog,
  RenameDocumentDialog,
  type CreateMode,
} from "../components/document-dialogs"
import {
  documentListKey,
  documentOptions,
  useWorkspaceDocuments,
  useWorkspaceMemories,
  useWorkspaceOptions,
} from "../lib/collab-api"
import { sortDocuments, type DocumentSort } from "../lib/document-format"
import "../workbench.css"

const viewModeKey = "collab-workbench:view-mode"
type ViewMode = "grid" | "list"

function readViewMode(): ViewMode {
  try {
    if (localStorage.getItem(viewModeKey) === "list") return "list"
  } catch {
    // Storage may be disabled.
  }
  return "grid"
}

const scopes = [
  { value: "all", title: "全部" },
  { value: "document", title: "文档" },
  { value: "template", title: "模板" },
  { value: "archived", title: "已归档" },
] as const

type Scope = (typeof scopes)[number]["value"]
type Group = Exclude<Scope, "all">

const groups = {
  document: { label: "文档列表", title: "文档", emptyMessage: "暂无文档" },
  template: { label: "模板列表", title: "模板", emptyMessage: "暂无模板" },
  archived: { label: "已归档列表", title: "已归档", emptyMessage: "暂无已归档文档" },
}

type Dialog =
  | { type: "create"; mode: CreateMode; defaultTemplateId?: string }
  | { type: "rename" | "delete"; doc: DocumentInfo }
  | { type: "memory"; path: string }

function DocumentGroup({
  group,
  items,
  viewMode,
  actions,
  filtered,
  clearSearch,
  emptyAction,
}: {
  group: Group
  items: DocumentInfo[]
  viewMode: ViewMode
  actions: DocumentActions
  filtered: boolean
  clearSearch: () => void
  emptyAction: ReactNode
}) {
  const { title, label, emptyMessage } = groups[group]
  return (
    <section aria-label={label} className="space-y-3">
      <h3 className="text-sm font-medium">{title}</h3>
      {items.length === 0 ? (
        <QueryStatus
          pending={false}
          error={null}
          empty
          filtered={filtered}
          emptyMessage={filtered ? "没有匹配的文档或模板" : emptyMessage}
          onResetFilters={clearSearch}
          emptyAction={emptyAction}
        />
      ) : viewMode === "grid" ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-3">
          {items.map((doc) => (
            <DocumentCard key={doc.id} doc={doc} actions={actions} />
          ))}
        </div>
      ) : (
        <DocumentListTable items={items} actions={actions} />
      )}
    </section>
  )
}

function WorkspaceGallery({ id, name, writable }: { id: string; name: string; writable: boolean }) {
  const navigate = useNavigate()
  const options = useWorkspaceOptions(id)
  const documents = useWorkspaceDocuments(options)
  const memories = useWorkspaceMemories(options)
  const cache = useQueryClient()
  const statusAction = useAction()
  const [scope, setScope] = useState<Scope>("all")
  const [search, setSearch] = useState("")
  const [sortBy, setSortBy] = useState<DocumentSort>("updated_desc")
  const [viewMode, setViewMode] = useState(readViewMode)
  const [dialog, setDialog] = useState<Dialog>()

  const records = documents.data ?? []
  const activeRecords = records.filter((doc) => doc.status !== "archived")
  const documentCount = activeRecords.filter((doc) => doc.doc_kind === "document").length
  const templateCount = activeRecords.length - documentCount
  const searchTerm = search.trim().toLowerCase()
  const result = sortDocuments(
    records.filter((doc) => doc.title.toLowerCase().includes(searchTerm)),
    sortBy,
  )
  const memoryPaths = new Set([
    "/outline.md",
    "/glossary.md",
    ...(memories.data ?? []).map((file) => file.path),
  ])
  const visibleGroups: Group[] = scope === "all" ? ["document", "template"] : [scope]

  function changeViewMode(mode: ViewMode) {
    setViewMode(mode)
    try {
      localStorage.setItem(viewModeKey, mode)
    } catch {
      // The gallery still works when storage is disabled.
    }
  }

  function openDocument(doc: DocumentInfo) {
    void navigate(`/workbench/documents/${doc.id}`)
  }

  function openMemory(path: string) {
    setDialog({ type: "memory", path })
  }

  function startCreate(mode: CreateMode) {
    setDialog({ type: "create", mode })
  }

  function closeDialog() {
    setDialog(undefined)
  }

  async function updateList(update: (items: DocumentInfo[]) => DocumentInfo[]) {
    const queryKey = documentListKey(id)
    await cache.cancelQueries({ queryKey, exact: true })
    cache.setQueryData<DocumentInfo[]>(queryKey, (items = []) => update(items))
    void cache.invalidateQueries({ queryKey, exact: true })
  }

  async function saveDocument(doc: DocumentInfo) {
    await updateList((items) => [doc, ...items.filter((item) => item.id !== doc.id)])
  }

  const actions: DocumentActions = {
    writable,
    updatingStatus: statusAction.busy,
    open: openDocument,
    createFromTemplate: (doc) =>
      setDialog({ type: "create", mode: "new", defaultTemplateId: doc.id }),
    rename: (doc) => setDialog({ type: "rename", doc }),
    toggleArchive: (doc) =>
      void statusAction.run(async () => {
        const { data } = await updateDocument({
          ...documentOptions(options, doc.id),
          body: { status: doc.status === "archived" ? "active" : "archived" },
        })
        await saveDocument(data)
      }),
    remove: (doc) => setDialog({ type: "delete", doc }),
  }

  return (
    <Tabs value={scope} onValueChange={setScope}>
      <TopbarContent
        leading={
          <TabsList variant="topbar" aria-label="文档范围">
            {scopes.map(({ value, title }) => (
              <TabsTrigger key={value} value={value} variant="topbar">
                {title}
              </TabsTrigger>
            ))}
          </TabsList>
        }
        actions={
          <>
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
                    onClick={() => openMemory(path)}
                  >
                    {path}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <div role="group" aria-label="视图方式" className="flex items-center gap-0.5">
              <Action
                size="icon-sm"
                aria-label="网格视图"
                title="网格视图"
                aria-pressed={viewMode === "grid"}
                className="aria-pressed:bg-accent aria-pressed:text-foreground"
                onClick={() => changeViewMode("grid")}
              >
                <Icons.Grid />
              </Action>
              <Action
                size="icon-sm"
                aria-label="列表视图"
                title="列表视图"
                aria-pressed={viewMode === "list"}
                className="aria-pressed:bg-accent aria-pressed:text-foreground"
                onClick={() => changeViewMode("list")}
              >
                <Icons.List />
              </Action>
            </div>
            {writable ? (
              <>
                <Button size="sm" variant="outline" onClick={() => startCreate("upload")}>
                  <Icons.Upload />
                  上传 DOCX
                </Button>
                <Button size="sm" onClick={() => startCreate("new")}>
                  <Icons.Plus />
                  新建文档
                </Button>
              </>
            ) : (
              <Chip dot="muted">只读访问</Chip>
            )}
          </>
        }
      />
      <div className="mx-auto w-full max-w-[1240px] px-4 py-5 sm:px-6 sm:py-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-medium break-words">{name}</h2>
            <p className="text-xs text-muted-foreground tabular-nums">
              {documents.data && `${documentCount} 篇文档 · ${templateCount} 个模板`}
            </p>
          </div>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="relative min-w-0 flex-1 sm:w-60">
              <Icons.Search className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="搜索文档和模板"
                placeholder="搜索文档和模板"
                className="h-8 pr-8 pl-8"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              {search && (
                <Action
                  aria-label="清空搜索"
                  size="icon-xs"
                  className="absolute top-1/2 right-1 -translate-y-1/2"
                  onClick={() => setSearch("")}
                >
                  <Icons.Close />
                </Action>
              )}
            </div>
            <Select
              aria-label="排序方式"
              className="h-8 shrink-0"
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value as DocumentSort)}
            >
              <option value="updated_desc">最近更新</option>
              <option value="created_desc">最近创建</option>
              <option value="title_asc">名称排序</option>
            </Select>
          </div>
        </div>
        <TabsContent value={scope} className="mt-6 space-y-6">
          <Feedback error={statusAction.error} />
          <QueryStatus
            pending={documents.isPending}
            error={documents.error}
            onRetry={() => void documents.refetch()}
          />
          {documents.data &&
            visibleGroups.map((group) => (
              <DocumentGroup
                key={group}
                group={group}
                items={result.filter((doc) =>
                  group === "archived"
                    ? doc.status === "archived"
                    : doc.status !== "archived" && doc.doc_kind === group,
                )}
                viewMode={viewMode}
                actions={actions}
                filtered={Boolean(searchTerm)}
                clearSearch={() => setSearch("")}
                emptyAction={
                  writable && (
                    <div className="flex flex-wrap gap-1">
                      <Action onClick={() => startCreate("new")}>新建文档</Action>
                      <Action onClick={() => startCreate("upload")}>上传 DOCX</Action>
                    </div>
                  )
                }
              />
            ))}
          {scope === "all" && (
            <section
              aria-label="空间记忆"
              className="space-y-3 border-t border-[var(--line-subtle)] pt-4"
            >
              <h3 className="text-sm font-medium">空间记忆</h3>
              <ul className="flex flex-wrap gap-2">
                {[...memoryPaths].map((path) => (
                  <li key={path}>
                    <Action
                      size="sm"
                      variant="outline"
                      className="rounded-full font-mono"
                      onClick={() => openMemory(path)}
                    >
                      <Icons.Doc />
                      {path}
                    </Action>
                  </li>
                ))}
              </ul>
              <QueryStatus
                pending={memories.isPending}
                error={memories.error}
                onRetry={() => void memories.refetch()}
              />
            </section>
          )}
        </TabsContent>
      </div>
      {writable && dialog?.type === "create" && (
        <CreateDocumentDialog
          mode={dialog.mode}
          defaultTemplateId={dialog.defaultTemplateId}
          templates={records.filter((doc) => doc.doc_kind === "template")}
          options={options}
          close={closeDialog}
          created={async (doc) => {
            await saveDocument(doc)
            closeDialog()
            openDocument(doc)
          }}
        />
      )}
      {writable && dialog?.type === "rename" && (
        <RenameDocumentDialog
          document={dialog.doc}
          options={options}
          close={closeDialog}
          renamed={async (doc) => {
            await saveDocument(doc)
            closeDialog()
          }}
        />
      )}
      {writable && dialog?.type === "delete" && (
        <DeleteDialog
          document={dialog.doc}
          options={options}
          close={closeDialog}
          deleted={async () => {
            await updateList((items) => items.filter((item) => item.id !== dialog.doc.id))
            closeDialog()
          }}
        />
      )}
      {dialog?.type === "memory" && (
        <MemoryDialog
          path={dialog.path}
          options={options}
          writable={writable}
          close={closeDialog}
        />
      )}
    </Tabs>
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
    <WorkspaceGallery
      key={`${user.id}:${workspace.id}:${workspace.ws_role}`}
      id={workspace.id}
      name={workspace.name}
      writable={workspace.ws_role === "ws_owner" || workspace.ws_role === "ws_editor"}
    />
  )
}
