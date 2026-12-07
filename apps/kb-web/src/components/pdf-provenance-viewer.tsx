import { useEffect, useRef, useState } from "react"
import { Link } from "react-router"
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist"
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import { Icons } from "@workspace/ui/components/icons"
import { ListGroupHeader } from "@workspace/ui/components/table"
import { Action, Chip } from "@workspace/ui/workbench/common"
import { normalizeBboxRect } from "../lib/bbox"
import { hasCanvas2D } from "../lib/canvas"
import { formatBbox, numeric, storageUrl } from "../lib/kb-api"
import { Formula } from "./formula"

type PageBbox = { pageNo: number; bbox: readonly number[] }

export type ProvenanceSource = {
  id: string
  documentId: string
  documentTitle: string
  fileName?: string
  mimeType?: string
  downloadUrl?: string | null
  pageNo: number
  activeBbox?: readonly number[] | null
  allPageBboxes: PageBbox[]
  sectionPath?: string
  content?: string
  contentType?: string
  latexContent?: string | null
  figureUrl?: string | null
}

function safeStorageUrl(value?: string | null) {
  if (!value) return undefined
  try {
    return storageUrl(value)
  } catch {
    return undefined
  }
}

function usePdfDocument(url?: string) {
  const [result, setResult] = useState<{ url?: string; pdf?: PDFDocumentProxy; failed?: true }>({
    url,
  })
  if (result.url !== url) setResult({ url })
  useEffect(() => {
    if (!url) return
    const source = url
    let disposed = false
    let loading: PDFDocumentLoadingTask | undefined

    async function load() {
      const { GlobalWorkerOptions, getDocument } = await import("pdfjs-dist")
      if (disposed) return
      GlobalWorkerOptions.workerSrc = workerUrl
      const assets = new URL(import.meta.env.BASE_URL + "pdfjs/", window.location.href)
      loading = getDocument({
        url: source,
        cMapUrl: new URL("cmaps/", assets).href,
        standardFontDataUrl: new URL("standard_fonts/", assets).href,
        iccUrl: new URL("iccs/", assets).href,
        wasmUrl: new URL("wasm/", assets).href,
      })
      const pdf = await loading.promise
      if (!disposed) setResult({ url: source, pdf })
    }

    void load().catch(() => {
      if (!disposed) setResult({ url: source, failed: true })
    })
    return () => {
      disposed = true
      void loading?.destroy().catch(() => {})
    }
  }, [url])
  return result.url === url && (result.pdf || result.failed) ? result : undefined
}

type PageProps = { source: ProvenanceSource; pageNo: number; zoom: number }
type PageSize = { width: number; height: number }

function BboxHighlights({ source, pageNo, size }: Omit<PageProps, "zoom"> & { size: PageSize }) {
  const active = pageNo === source.pageNo ? source.activeBbox : null
  const boxes = new Map(
    source.allPageBboxes
      .filter((item) => item.pageNo === pageNo)
      .map(({ bbox }) => [bbox.join(), bbox]),
  )
  if (active) boxes.set(active.join(), active)
  return (
    <div className="pointer-events-none absolute inset-0">
      {[...boxes].map(([key, bbox]) => {
        const rect = normalizeBboxRect(bbox, size.width, size.height)
        if (!rect) return null
        const selected = key === active?.join()
        return (
          <div
            key={key}
            role={selected ? "img" : undefined}
            aria-label={selected ? formatBbox(pageNo, bbox) : undefined}
            aria-hidden={selected ? undefined : true}
            data-bbox-highlight={selected ? "true" : undefined}
            className={
              selected
                ? "absolute z-10 border-2 border-[var(--accent-brand)] bg-[color-mix(in_srgb,var(--accent-brand)_21%,transparent)]"
                : "absolute border border-dashed border-[var(--accent-brand)] opacity-50"
            }
            style={{
              left: `${rect.left * 100}%`,
              top: `${rect.top * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          >
            {selected && (
              <span
                aria-hidden="true"
                className="absolute -top-px -left-px rounded-br-sm bg-[var(--accent-brand)] px-1 font-mono text-[10px] leading-3 text-primary-foreground"
              >
                BBox
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

function CoordinatePage({ source, pageNo, zoom }: PageProps) {
  return (
    <div
      role="group"
      aria-label="原文页坐标示意画布"
      className="relative mx-auto aspect-[612/792] shrink-0 border border-border bg-[var(--bg-panel)] bg-[linear-gradient(var(--line-subtle)_1px,transparent_1px),linear-gradient(90deg,var(--line-subtle)_1px,transparent_1px)] bg-[size:20px_20px]"
      style={{ width: `${zoom * 100}%` }}
    >
      <div className="absolute top-2 left-2 flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
        <Chip mono>{formatBbox(pageNo)}</Chip>
        原文页坐标示意
      </div>
      <BboxHighlights source={source} pageNo={pageNo} size={{ width: 612, height: 792 }} />
    </div>
  )
}

function PdfPage({ pdf, source, pageNo, zoom }: PageProps & { pdf: PDFDocumentProxy }) {
  const viewport = useRef<HTMLDivElement>(null)
  const drawing = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [size, setSize] = useState<PageSize>()
  const [failed, setFailed] = useState(false)
  const pixels = Math.round(width * zoom * Math.min(window.devicePixelRatio || 1, 2))

  useEffect(() => {
    const host = viewport.current
    if (!host) return
    const measure = () => setWidth(host.clientWidth)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (pixels <= 0) return
    let disposed = false
    let renderTask: RenderTask | undefined

    async function render() {
      const page = await pdf.getPage(pageNo)
      if (disposed) return
      const base = page.getViewport({ scale: 1 })
      const scale = Math.min(
        pixels / base.width,
        Math.sqrt(16_000_000 / (base.width * base.height)),
      )
      const view = page.getViewport({ scale })
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.ceil(view.width))
      canvas.height = Math.max(1, Math.ceil(view.height))
      canvas.className = "block size-full"
      canvas.setAttribute("aria-hidden", "true")
      renderTask = page.render({ canvas, viewport: view })
      await renderTask.promise
      if (!disposed) {
        drawing.current?.replaceChildren(canvas)
        setSize({ width: base.width, height: base.height })
        setFailed(false)
      }
    }

    void render().catch(() => {
      if (!disposed) setFailed(true)
    })
    return () => {
      disposed = true
      renderTask?.cancel()
    }
  }, [pdf, pageNo, pixels])

  return (
    <div ref={viewport}>
      {failed && (
        <p role="status" className="mb-2 text-xs text-[var(--fg-secondary)]">
          此 PDF 页无法渲染，已显示坐标示意。
        </p>
      )}
      {!failed && !size && (
        <p role="status" className="p-2">
          正在渲染 PDF…
        </p>
      )}
      <div
        role="group"
        aria-label={`PDF 原文 ${formatBbox(pageNo)}`}
        hidden={failed || !size}
        className="relative mx-auto shrink-0 bg-white"
        style={{ width: `${zoom * 100}%`, aspectRatio: size && size.width / size.height }}
      >
        <div ref={drawing} className="absolute inset-0" />
        {size && <BboxHighlights source={source} pageNo={pageNo} size={size} />}
      </div>
      {failed && <CoordinatePage source={source} pageNo={pageNo} zoom={zoom} />}
    </div>
  )
}

export function PdfProvenanceViewer({ source }: { source: ProvenanceSource }) {
  const [supported] = useState(hasCanvas2D)
  const [zoom, setZoom] = useState(1)
  const [navigation, setNavigation] = useState<{ id: string; pageNo: number }>()
  const download = safeStorageUrl(source.downloadUrl)
  const figure = safeStorageUrl(source.figureUrl)
  const isPdf =
    source.mimeType === "application/pdf" || source.fileName?.toLowerCase().endsWith(".pdf")
  const pdfUrl = supported && isPdf ? download : undefined
  const loaded = usePdfDocument(pdfUrl)
  const pdf = loaded?.pdf
  const requested = navigation?.id === source.id ? navigation.pageNo : source.pageNo
  const pageNo = Math.min(Math.max(1, requested), pdf?.numPages ?? Infinity)
  const activeBbox = pageNo === source.pageNo ? source.activeBbox : null
  const pageProps = { source, pageNo, zoom }
  const goToPage = (pageNo: number) => setNavigation({ id: source.id, pageNo })

  return (
    <section aria-label="PDF 原文页码与 Bounding Box 高亮溯源">
      <ListGroupHeader>PDF 原文页码与 Bounding Box 高亮溯源</ListGroupHeader>
      <div className="space-y-2 px-4 py-3">
        <h3 className="text-[14px] leading-[21px] font-medium break-words">
          {source.documentTitle}
        </h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-[18px]">
          <Link
            to={`/review?document=${encodeURIComponent(source.documentId)}`}
            className="text-primary hover:underline"
          >
            查看文献审核
          </Link>
          {download && (
            <a
              href={download}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-primary hover:underline"
            >
              <Icons.Download /> 打开原文
            </a>
          )}
        </div>
        <p
          className={`w-fit rounded-sm bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--fg-secondary)] ${numeric}`}
        >
          {formatBbox(pageNo, activeBbox)}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 border-y border-[var(--line-subtle)] px-3 py-1">
        <div role="group" aria-label="原文翻页" className="flex items-center gap-1">
          <Action disabled={!pdf || pageNo <= 1} onClick={() => goToPage(pageNo - 1)}>
            上一页
          </Action>
          {pdf && (
            <span className={`text-xs ${numeric}`}>
              {pageNo} / {pdf.numPages}
            </span>
          )}
          <Action disabled={!pdf || pageNo >= pdf.numPages} onClick={() => goToPage(pageNo + 1)}>
            下一页
          </Action>
        </div>
        <div role="group" aria-label="原文缩放" className="flex items-center gap-1">
          <Action
            aria-label="缩小原文"
            disabled={zoom <= 0.5}
            onClick={() => setZoom((value) => Math.max(0.5, value / 1.25))}
          >
            −
          </Action>
          <Action
            aria-label="放大原文"
            disabled={zoom >= 3}
            onClick={() => setZoom((value) => Math.min(3, value * 1.25))}
          >
            +
          </Action>
          <Action onClick={() => setZoom(1)}>适配</Action>
        </div>
      </div>
      <div className="max-h-[56vh] overflow-auto bg-[var(--bg-subtle)] p-3">
        {loaded?.failed && (
          <p role="status" className="mb-2 text-xs text-[var(--fg-secondary)]">
            PDF 无法加载，已显示坐标示意。
          </p>
        )}
        {pdf && <PdfPage key={`${pdfUrl}:${pageNo}`} pdf={pdf} {...pageProps} />}
        {!pdf && pdfUrl && !loaded && (
          <p role="status" className="p-2">
            正在加载 PDF…
          </p>
        )}
        {!pdf && (!pdfUrl || loaded?.failed) && <CoordinatePage {...pageProps} />}
      </div>
      {(source.content || source.latexContent || figure || source.sectionPath) && (
        <div className="space-y-2 border-t border-[var(--line-subtle)] px-4 py-3">
          {source.sectionPath && (
            <p className="text-xs text-[var(--fg-secondary)]">{source.sectionPath}</p>
          )}
          {source.contentType === "formula" ? (
            <Formula latex={source.latexContent || source.content || ""} />
          ) : source.contentType === "figure" && figure ? (
            <img
              src={figure}
              alt={source.content || "原文图件"}
              referrerPolicy="no-referrer"
              className="max-h-72 max-w-full object-contain"
            />
          ) : (
            <p className="break-words whitespace-pre-wrap">{source.content}</p>
          )}
        </div>
      )}
    </section>
  )
}
