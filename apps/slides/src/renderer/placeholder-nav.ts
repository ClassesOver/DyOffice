/**
 * PowerPoint for Windows: Ctrl+Enter while editing commits the text and moves the
 * caret into the next placeholder in spTree order; past the last one it inserts a
 * slide with the same layout and enters that slide's first placeholder.
 */
import type { RenderNode } from '@genoffice/pptx-render'
import type { ActionCtx } from './action-context'
import type { EditParagraph } from '../shared/ipc'
import { mergeSlideUpdate } from '../shared/slide-update'
import { FIT_WIDTH } from './app-constants'
import { isEditableText } from './konva-adapter'
import { paragraphsBlank } from './textbox-insert'

/** Header/footer placeholders are not on PowerPoint's Ctrl+Enter cycle */
const SKIPPED = new Set(['dt', 'ftr', 'sldNum'])

const isPlaceholder = (n: RenderNode): boolean =>
  !n.decoration && isEditableText(n) && !!n.placeholder && !SKIPPED.has(n.placeholder)

export function firstPlaceholderId(nodes: RenderNode[]): string | null {
  return nodes.find(isPlaceholder)?.sourceId ?? null
}

/** Next top-level placeholder after currentId (any node kind); a currentId not in nodes scans from the start. */
export function nextPlaceholderId(nodes: RenderNode[], currentId: string): string | null {
  const from = nodes.findIndex((n) => n.sourceId === currentId) + 1
  return nodes.slice(from).find(isPlaceholder)?.sourceId ?? null
}

export async function nextPlaceholder(
  getCtx: () => ActionCtx,
  paragraphs: EditParagraph[] | null,
  acceptSnapshot: () => boolean = () => true,
): Promise<void> {
  const ctx = getCtx()
  const { editing, slide, current } = ctx
  if (!editing || !slide) return
  if (editing.discardIfEmpty && (!paragraphs || paragraphsBlank(paragraphs))) {
    const updated = await window.slidesApi.deleteElement({
      slideIndex: current,
      sourceId: editing.sourceId,
    })
    if (!updated) return
    ctx.applySlide(current, updated)
  } else if (paragraphs) {
    const updated = await window.slidesApi.editText({
      slideIndex: current,
      sourceId: editing.sourceId,
      paragraphs,
      ...(editing.groupId ? { groupId: editing.groupId } : {}),
    })
    if (!updated) return
    ctx.applySlide(current, updated)
  }
  if (getCtx().editing !== editing || !acceptSnapshot()) return
  const next = nextPlaceholderId(slide.nodes, editing.groupId ?? editing.sourceId)
  if (next) {
    ctx.setSelectedIds([next])
    ctx.setEditing({ sourceId: next })
    return
  }
  const r = await window.slidesApi.addBlankSlide({ sourceIndex: current, fitWidthPx: FIT_WIDTH })
  if (!r) {
    if (getCtx().editing === editing && acceptSnapshot()) {
      ctx.setEditing(null)
      ctx.setSelectedIds([editing.sourceId])
    }
    return
  }
  const first = firstPlaceholderId(
    r.slides.find((s) => s.partPath === r.order[r.index])?.nodes ?? [],
  )
  ctx.setSlides((slides) => mergeSlideUpdate(slides, r))
  ctx.setDirty(true)
  const active = getCtx()
  if (active.editing !== editing || !acceptSnapshot()) {
    // The user may now be editing a later slide whose index shifted on insertion.
    const newIndex = (index: number) => r.order.indexOf(active.slides[index]?.partPath ?? '')
    const currentIndex = newIndex(active.current)
    if (currentIndex >= 0 && currentIndex !== active.current) ctx.setCurrent(currentIndex)
    const selected = active.selectedSlides.map(newIndex)
    if (selected.every(index => index >= 0) && selected.some((index, i) => index !== active.selectedSlides[i])) {
      ctx.setSelectedSlides(selected)
    }
    return
  }
  ctx.setCurrent(r.index)
  ctx.setSelectedSlides([r.index])
  ctx.setSelectedIds(first ? [first] : [])
  ctx.setEditing(first ? { sourceId: first } : null)
}
