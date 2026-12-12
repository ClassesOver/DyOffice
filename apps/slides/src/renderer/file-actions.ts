/**
 * File actions extracted from App.tsx: save / save-as, image & PDF
 * export. Each function takes the ActionCtx built fresh per call.
 * (Printing lives in components/PrintDialog.tsx — preview + options dialog.)
 */
import type { RenderSlide } from '@genoffice/pptx-render'
import type { ExportPdfLink } from '../shared/ipc'
import { baseName } from '../shared/base-name'
import { modelSaveAsName } from './file-naming'
import type { ActionCtx } from './action-context'
import { waitForSlideFonts } from './doc-fonts'
import { collectExportPdfLinks } from './export-links'
import { renderSlidesToPdfPages, type PdfExportPages } from './export-pages'
import type { NodeRaster } from './export-svg'
import { rasterizeSlideNode, renderSlideImagePages, renderSlidesToImageBase64 } from './export-render'
import {
  exportVideo,
  type VideoExportOptions,
  type VideoExportResult,
} from './video-export/export-video'
import { getLang, t } from './i18n/locale'
import { showToast } from './components/toast-bus'

/**
 * If a text box/table is still being edited on ⌘S/close-save, blur first so the
 * overlay commits (blur→commitEdit), and save only after the commit lands —
 * otherwise we save pre-edit content and get a dirty-close prompt again.
 */
export async function flushActiveEdit(ctx: ActionCtx): Promise<boolean> {
  const active = document.activeElement as HTMLElement | null
  if (active?.isContentEditable) active.blur()
  return waitForActiveEdit(ctx)
}

export async function waitForActiveEdit(ctx: ActionCtx): Promise<boolean> {
  // A button click can move focus before the asynchronous blur commit finishes.
  // The editing ref, not the currently focused node, owns the pending state.
  for (let i = 0; i < 40 && ctx.editingActiveRef.current; i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (ctx.editingActiveRef.current) {
    const pending = t('appEditCommitPending')
    ctx.setStatus(pending)
    showToast(pending, 'error')
    return false
  }
  return true
}

/**
 * After save, the main process reopens the file with all-new element ids: swap
 * the render tree, mapping selection/edit state to new ids by per-page node ordinal.
 */
export function adoptSavedSlides(ctx: ActionCtx, next: RenderSlide[]): void {
  const page = ctx.slides[ctx.current]
  const remap = (id: string) => {
    const i = page?.nodes.findIndex((n) => n.sourceId === id) ?? -1
    return i >= 0 ? (next[ctx.current]?.nodes[i]?.sourceId ?? null) : null
  }
  ctx.setSelectedIds((ids) => ids.map(remap).filter((x): x is string => x !== null))
  ctx.setEnteredGroupId(null) // Group children ids can't be mapped by top-level ordinal; exit in-group editing after save
  // A stale edit target (page gone, deck shrunk) cannot be mapped: drop it rather than keep an id no node owns
  ctx.setEditing((e) => {
    const id = e && remap(e.sourceId)
    return id ? { sourceId: id } : null
  })
  ctx.setEditingCell((c) => {
    const id = c && remap(c.sourceId)
    return id && c ? { ...c, sourceId: id } : null
  })
  ctx.setSlides(next)
}

/**
 * Serializes save passes: a call that arrives while a save is in flight waits
 * for it instead of running concurrently. Two overlapping saves write the
 * same file with two `createWriteStream` pipes — interleaved zip streams,
 * truncated pptx, or EPERM/EBUSY on Windows. The queue is a simple promise
 * chain: each caller awaits the previous tail, then runs its own pass.
 */
let saveTail: Promise<unknown> | null = null

async function flushNotesForSave(ctx: ActionCtx): Promise<boolean> {
  const error = await ctx.flushNotes()
  if (!error) return true
  const failed = t('appStatusSaveFailed', { error })
  ctx.setStatus(failed)
  showToast(failed, 'error')
  return false
}

/**
 * Runs `pass` after the in-flight save (if any) finishes, and becomes the
 * tail subsequent saves wait on. A pass that throws still releases the
 * queue; the error propagates to its own caller only.
 */
async function runSerialized<T>(pass: () => Promise<T>): Promise<T> {
  const prior = saveTail
  const current = (async (): Promise<T> => {
    if (prior) await prior.catch(() => undefined)
    return pass()
  })()
  const tail = current.then(
    () => undefined,
    () => undefined,
  )
  saveTail = tail
  void current.then(
    () => {
      if (saveTail === tail) saveTail = null
    },
    () => {
      if (saveTail === tail) saveTail = null
    },
  )
  return current
}

export async function save(getCtx: () => ActionCtx, quiet = false): Promise<boolean> {
  return runSerialized(async () => {
    // resolved only now: a queued pass must remap selection against the tree the prior save adopted
    const ctx = getCtx()
    if (!await flushActiveEdit(ctx)) return false
    if (!await flushNotesForSave(ctx)) return false
    // No name is proposed here: a save never waits on a model round-trip. An
    // untitled deck keeps the app's own name, the localized "Untitled
    // presentation" the main process produces in `pickDraftPath`.
    const r = await window.slidesApi.save()
    if (r.ok) {
      if (r.slides) adoptSavedSlides(ctx, r.slides)
      if (r.path) ctx.setPath(r.path)
      ctx.setDirty(false)
      if (ctx.notesDraftsPending()) {
        ctx.setStatus(t('appEditCommitPending'))
        return false
      }
      const saved = t('appStatusSaved')
      ctx.setStatus(saved)
      if (!quiet) showToast(saved)
    } else {
      const failed = t('appStatusSaveFailed', { error: r.error ?? t('appErrorCanceled') })
      ctx.setStatus(failed)
      // quiet suppresses the success toast only — a failed save (incl. the 30s
      // auto-save) must surface, or edits silently stop reaching disk
      showToast(failed, 'error')
    }
    return r.ok
  })
}

export async function saveAs(getCtx: () => ActionCtx, copy?: SlidesNamedCopy['save']): Promise<void> {
  await saveAsWithName(getCtx, null, copy)
}

/**
 * Ask the model to name this deck, on request, then open Save As with its
 * answer prefilled.
 *
 * The stem goes into the dialog rather than renaming the file on disk: a deck
 * that may be open elsewhere, presented from another machine, or synced is not
 * something to move behind the reader's back. A declined or empty answer
 * leaves the dialog on the deck's current name, so this is a no-op rather than
 * a failure.
 */
export type SlidesNamedCopy = {
  suggest(input: {content:string}): Promise<string>
  save(stem:string): Promise<void>
}
export async function nameWithAi(getCtx: () => ActionCtx, copy?: SlidesNamedCopy): Promise<void> {
  const ctx = getCtx()
  // the model reads the deck, so an edit still being typed has to land first
  const editing = ctx.editingActiveRef.current
  if (!await flushActiveEdit(ctx)) return
  // that commit can replace the deck, so read it again rather than from the
  // snapshot taken before the flush
  const deck = editing ? getCtx() : ctx
  const stem = await modelSaveAsName(deck.slides, copy?.suggest)
  if (!stem) return
  await saveAsWithName(getCtx, `${stem}.pptx`, copy?.save)
}

/**
 * Save As with a name the reader (or the model, via `nameWithAi`) chose.
 *
 * A null name means "the deck's current name", which is read inside the queue:
 * a save that landed while this call was waiting may have changed it.
 */
export async function saveAsWithName(
  getCtx: () => ActionCtx, name: string | null, copy?: SlidesNamedCopy['save'],
): Promise<void> {
  // Same queue as save(): Save + Save As (or double Save As) write through
  // the same main-process pipe and would interleave without it.
  await runSerialized(async () => {
    const ctx = getCtx()
    if (!await flushActiveEdit(ctx)) return
    if (!await flushNotesForSave(ctx)) return
    const target = name ?? (currentDocumentName(ctx) || 'presentation.pptx')
    if (copy) {
      await copy(target.replace(/\.pptx$/i, ''))
      return
    }
    const r = await window.slidesApi.saveAs(target)
    if (r.ok) {
      if (r.slides) adoptSavedSlides(ctx, r.slides)
      ctx.setPath(r.path ?? ctx.path)
      ctx.setDirty(false)
      if (ctx.notesDraftsPending()) {
        ctx.setStatus(t('appEditCommitPending'))
        return
      }
      const saved = t('appStatusSavedAs')
      ctx.setStatus(saved)
      showToast(saved)
    } else if (r.error) {
      // a canceled dialog returns ok:false without error — only real write
      // failures surface, matching the docs/sheets save-as feedback
      const failed = t('appStatusSaveFailed', { error: r.error })
      ctx.setStatus(failed)
      showToast(failed, 'error')
    }
  })
}

function currentDocumentName(ctx: ActionCtx): string {
  return ctx.getDocumentName?.() || baseName(ctx.path ?? '')
}

/** Export base name: file name without the .pptx extension */
export function exportBaseName(ctx: ActionCtx): string {
  return (currentDocumentName(ctx) || t('appUntitledPresentation')).replace(/\.pptx$/i, '')
}

export type SlideImageDownload = (baseName: string, format: 'png' | 'jpg', count: number, pages: AsyncIterable<string>) => Promise<string>

/** Render visible slides at 2x, then hand the output to the host. */
export async function exportImages(ctx: ActionCtx, format: 'png' | 'jpg' = 'png', download?: SlideImageDownload, signal?: AbortSignal): Promise<void> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (visible.length === 0) {
    ctx.setStatus(t('appExportNoSlides'))
    return
  }
  try {
    if (download) {
      if (visible.some(slide => slide.widthPx > 4096 || slide.heightPx > 4096 || slide.widthPx * slide.heightPx > 4 * 1024 * 1024)) {
        throw new Error('Slide dimensions exceed the image export limit')
      }
      ctx.setStatus(t('appExportImagesProgress', { count: visible.length }))
      const images = await ctx.loadExportImages(visible, signal)
      const pages = renderSlideImagePages(visible, images, {format, ...(signal ? {signal} : {})})
      const destination = await download(exportBaseName(ctx), format, visible.length, pages)
      ctx.setStatus(t('appExportImagesDone', {count:visible.length, dir:destination}))
      return
    }
    const dir = await window.slidesApi.pickExportDir()
    if (!dir) return
    ctx.setStatus(t('appExportImagesProgress', { count: visible.length }))
    const pages = await renderSlidesToImageBase64(visible, ctx.images, { format })
    const r = await window.slidesApi.exportImages({
      dir,
      baseName: exportBaseName(ctx),
      format,
      pngsBase64: pages,
    })
    ctx.setStatus(
      r.ok
        ? t('appExportImagesDone', { count: r.paths?.length ?? 0, dir })
        : t('appExportImagesFailed', { error: r.error ?? t('appUnknownError') }),
    )
  } catch (err) {
    ctx.setStatus(t('appExportImagesFailed', { error: String(err) }))
  }
}

export type PickVideoSaveFile = (name: string) => Promise<{id: number; name: string} | null>

/** Export as video: save dialog, then the offline show encoded to MP4; the dialog shows progress and cancels */
export async function exportVideoFile(
  ctx: ActionCtx,
  opts: VideoExportOptions,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  browserDownload = false,
  pickVideoSaveFile?: PickVideoSaveFile,
): Promise<VideoExportResult> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (!visible.length) {
    ctx.setStatus(t('appExportNoSlides'))
    return { ok: false, cancelled: true }
  }
  let target: {id: number; name: string} | null = null
  let r: VideoExportResult
  try {
    const name = `${exportBaseName(ctx)}.mp4`
    if (pickVideoSaveFile) target = await pickVideoSaveFile(name)
    const path = pickVideoSaveFile ? target?.name : await window.slidesApi.pickExportVideoPath(name)
    if (!path || signal.aborted) return { ok: false, cancelled: true }
    const images = browserDownload ? await ctx.loadExportImages(visible, signal) : ctx.images
    r = await exportVideo(
      { slides: ctx.slides, images, path, requireNarration: browserDownload, ...(target ? {openedFileId: target.id} : {}) },
      opts,
      onProgress,
      signal,
    )
  } catch (error) {
    r = signal.aborted ? { ok: false, cancelled: true } : { ok: false, error: String(error) }
  } finally {
    // Image loading or codec setup may fail before the encoder takes ownership.
    if (target) await window.slidesApi.videoFileClose(target.id, true).catch(() => {})
  }
  if (r.ok) {
    ctx.setStatus(t('appExportVideoDone', { path: r.path }))
    showToast(t('appExportVideoDone', { path: r.path }))
  } else if (!r.cancelled) {
    const msg = r.unsupported
      ? t('appExportVideoUnsupported')
      : t('appExportVideoFailed', { error: r.error })
    ctx.setStatus(msg)
    showToast(msg, 'error')
  }
  return r
}

/**
 * Read the shape and text hyperlinks for all visible pages before publishing the PDF.
 */
async function collectPdfLinks(ctx: ActionCtx): Promise<ExportPdfLink[][]> {
  const modelIndexes = ctx.slides.flatMap((s, i) => (s.hidden ? [] : [i]))
  const pageOfModelIndex = new Map(modelIndexes.map((mi, page) => [mi, page] as const))
  try {
    const linkLists: Awaited<ReturnType<typeof window.slidesApi.getSlideLinks>>[] = []
    const runLinkLists: Awaited<ReturnType<typeof window.slidesApi.getRunLinks>>[] = []
    // Keep the renderer's link reads inside the browser bridge's queue limit.
    for (let offset = 0; offset < modelIndexes.length; offset += 16) {
      const batch = modelIndexes.slice(offset, offset + 16)
      // Let queued reads finish before reporting a failure and accepting another export.
      const results = await Promise.all(batch.map(index => Promise.allSettled([
        window.slidesApi.getSlideLinks(index),
        window.slidesApi.getRunLinks(index),
      ])))
      for (const [elements, runs] of results) {
        if (elements.status === 'rejected') throw elements.reason
        if (runs.status === 'rejected') throw runs.reason
        if (!Array.isArray(elements.value) || !Array.isArray(runs.value)) throw new Error('Missing slide link list')
        linkLists.push(elements.value)
        runLinkLists.push(runs.value)
      }
    }
    const visible = modelIndexes.map((mi) => ctx.slides[mi]!)
    return collectExportPdfLinks(visible, linkLists, runLinkLists, pageOfModelIndex)
  } catch (cause) {
    throw new Error(getLang() === 'zh' ? '无法读取幻灯片超链接，请重试。' : 'Could not read slide hyperlinks. Try again.', { cause })
  }
}

export type SlidePdfPages = PdfExportPages & { widthPx: number; heightPx: number; links: ExportPdfLink[][] }
export type BrowserPdfNodeRaster = (page: number, node: number, signal: AbortSignal) => Promise<NodeRaster | null>
export type BrowserSlidePdfExport = (
  baseName: string,
  render: () => Promise<SlidePdfPages & {
    rasterNode: BrowserPdfNodeRaster
    rasterPage: (index: number, signal: AbortSignal) => Promise<string>
  }>,
) => Promise<string | null>
export type BrowserSlidePdfPrint = (baseName: string, pages: SlidePdfPages) => Promise<void>

function checkBrowserPdfDimensions(slides: ActionCtx['slides']): void {
  if (slides.some(slide => slide.widthPx > 4096 || slide.heightPx > 4096 || slide.widthPx * slide.heightPx > 4 * 1024 * 1024)) {
    throw new Error('Slide dimensions exceed the PDF export limit')
  }
}

export async function printSearchablePdf(ctx: ActionCtx, print: BrowserSlidePdfPrint): Promise<void> {
  const visible = ctx.slides.filter(slide => !slide.hidden)
  const first = visible[0]
  if (!first) {
    ctx.setStatus(t('appExportNoSlides'))
    return
  }
  try {
    checkBrowserPdfDimensions(visible)
    ctx.setStatus(t('appPrintProgress'))
    const links = await collectPdfLinks(ctx)
    const images = await ctx.loadExportImages(visible)
    await waitForSlideFonts()
    const pages = await renderSlidesToPdfPages(visible, images, 64 * 1024 * 1024)
    if (pages.pages.some(page => 'png' in page && !page.png)) throw new Error('A slide could not be rendered.')
    await print(exportBaseName(ctx), {...pages, widthPx:first.widthPx, heightPx:first.heightPx, links})
    ctx.setStatus('')
  } catch (error) {
    ctx.setStatus(t('appPrintFailed', { error: String(error) }))
  }
}

/**
 * Export as PDF: each page (skipping hidden ones) rendered to vector SVG (text
 * stays text; a page the SVG backend cannot build falls back to its 2x PNG);
 * main process printToPDF in a hidden window.
 *
 * `outPath` skips the save dialog — the headless CLI entry already knows where
 * the file goes. Resolves true only when a PDF was written.
 */
export async function exportPdf(ctx: ActionCtx, outPath?: string, browserExport?: BrowserSlidePdfExport): Promise<boolean> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (visible.length === 0) {
    ctx.setStatus(t('appExportNoSlides'))
    return false
  }
  try {
    if (browserExport) {
      checkBrowserPdfDimensions(visible)
      const path = await browserExport(exportBaseName(ctx),async () => {
        ctx.setStatus(t('appExportPdfProgress'))
        const links = await collectPdfLinks(ctx)
        const images = await ctx.loadExportImages(visible)
        await waitForSlideFonts()
        const limit = 64 * 1024 * 1024
        const pages = await renderSlidesToPdfPages(visible, images, limit, {
          browserPdf: true,
        })
        return {
          ...pages, widthPx: visible[0].widthPx, heightPx: visible[0].heightPx,
          links,
          async rasterNode(pageIndex, nodeIndex, signal) {
            signal.throwIfAborted()
            const slide = visible[pageIndex]
            const node = slide?.nodes[nodeIndex]
            if (!node) throw Error('Unknown PDF slide object')
            const raster = await rasterizeSlideNode(node, slide, images)
            signal.throwIfAborted()
            return raster
          },
          async rasterPage(index, signal) {
            const [png] = await renderSlidesToImageBase64([visible[index]], images, { maxOutputChars: limit, signal })
            return png
          },
        }
      })
      ctx.setStatus(path ? t('appExportPdfDone',{path}) : '')
      return Boolean(path)
    }
    const target = outPath ?? (await window.slidesApi.pickExportPdfPath(`${exportBaseName(ctx)}.pdf`))
    if (!target) return false
    ctx.setStatus(t('appExportPdfProgress'))
    const { pages, fontCss } = await renderSlidesToPdfPages(visible, ctx.images)
    // Desktop file export has historically allowed a local PDF without optional annotations.
    const links = await collectPdfLinks(ctx).catch(() => [])
    const r = await window.slidesApi.exportPdf({
      filePath: target,
      pages,
      widthPx: visible[0].widthPx,
      heightPx: visible[0].heightPx,
      links,
      fontCss,
    })
    ctx.setStatus(
      r.ok
        ? t('appExportPdfDone', { path: r.path ?? '' })
        : t('appExportPdfFailed', { error: r.error ?? t('appUnknownError') }),
    )
    return r.ok
  } catch (err) {
    ctx.setStatus(t('appExportPdfFailed', { error: String(err) }))
    return false
  }
}
