import {isDeepStrictEqual} from 'node:util'
import {duplicateSlideOps} from '../../slides/src/shared/slide-selection.ts'

export const MAX_RENDER_SLIDES = 200
export const PPTX_OPERATION_BYTES = 256 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const MAX_PPTX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_PPTX_IMAGE_BASE64 = Math.ceil(MAX_PPTX_IMAGE_BYTES / 3) * 4

/** Count only media at the fields consumed by picture-bullet operations.
 * Both the HTTP route and child charge the remaining JSON to the text budget. */
export function pictureBulletBase64Length(op: unknown): number {
  if (!record(op)) return 0
  const formats = op.op === 'setText' && Array.isArray(op.paragraphs) ? op.paragraphs
    : op.op === 'setParagraphFormat' ? [op.format] : []
  let total = 0
  for (const format of formats) {
    if (record(format) && format.bullet === 'blip' && record(format.bulletImage) &&
        typeof format.bulletImage.base64 === 'string') total += format.bulletImage.base64.length
  }
  return total
}

/** Deck-wide commands and selection formatting can exceed the ordinary batch count.
 * The complete transaction still shares the request byte budget. */
export function withinPptxBatchLimit(ops: readonly unknown[], isolation?: 'atomic' | 'per_op'): boolean {
  if (ops.length <= 100) return true
  if (ops.length <= MAX_RENDER_SLIDES && ops.every(op => record(op) && (op.op === 'setTransition' || op.op === 'setAdvanceTime'))) return true

  const first = ops[0]
  if (ops.length <= MAX_RENDER_SLIDES && isolation !== 'per_op' && record(first) && first.op === 'setBackground' &&
      ['solid','gradient','reset','graphics'].includes(String(first.kind))) {
    return ops.every((op, slide) => isDeepStrictEqual(op, {...first, target:{slide}}))
  }
  // The desktop reorder plan fills successive positions using pages later in the deck.
  if (ops.length < MAX_RENDER_SLIDES && isolation !== 'per_op' && record(first) && first.op === 'moveSlide') {
    let previousTo = -1
    return ops.every(step => {
      if (!record(step) || !record(step.target)) return false
      const from = step.target.slide
      const to = step.to
      if (typeof from !== 'number' || !Number.isSafeInteger(from) || from >= MAX_RENDER_SLIDES) return false
      if (typeof to !== 'number' || !Number.isSafeInteger(to) || to <= previousTo || to >= from) return false
      previousTo = to
      return isDeepStrictEqual(step, {op:'moveSlide', target:{slide:from}, to})
    })
  }
  if (ops.length < MAX_RENDER_SLIDES && isolation !== 'per_op' && record(first) && first.op === 'deleteSlide') {
    let previous = MAX_RENDER_SLIDES
    return ops.every(step => {
      if (!record(step) || !record(step.target)) return false
      const slide = step.target.slide
      if (typeof slide !== 'number' || !Number.isSafeInteger(slide) || slide < 0 || slide >= previous) return false
      previous = slide
      return isDeepStrictEqual(step, {op:'deleteSlide', target:{slide}})
    })
  }
  // Copying n slides as one block takes 2n - 1 steps and produces at least 2n slides.
  if (ops.length < MAX_RENDER_SLIDES && isolation !== 'per_op' && record(first) && first.op === 'duplicateSlide') {
    const sources: number[] = []
    for (const step of ops) {
      if (!record(step)) return false
      if (step.op !== 'duplicateSlide') continue
      const index = record(step.target) ? step.target.slide : undefined
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= MAX_RENDER_SLIDES) return false
      sources.push(index)
    }
    return isDeepStrictEqual(ops, duplicateSlideOps(sources))
  }
  if (ops.length <= MAX_RENDER_SLIDES && record(first) && first.op === 'setHidden' && typeof first.hidden === 'boolean') {
    const slides = new Set<number>()
    return ops.every(op => {
      if (!record(op) || op.op !== 'setHidden' || op.hidden !== first.hidden || !record(op.target)) return false
      const index = op.target.slide
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= MAX_RENDER_SLIDES || slides.has(index)) return false
      slides.add(index)
      return true
    })
  }
  if (isolation !== 'per_op' || !record(first) || !record(first.target)) return false
  if (first.op !== 'setFont' && first.op !== 'setParagraphFormat') return false
  const field = first.op === 'setFont' ? 'font' : 'format'
  const slide = first.target.slide
  const patch = first[field]
  if (typeof slide !== 'number' || !Number.isSafeInteger(slide) || slide < 0 || !record(patch)) return false

  const ids = new Set<string>()
  return ops.every(op => {
    if (!record(op) || op.op !== first.op || op.group !== first.group || !record(op.target) || op.target.slide !== slide) return false
    const id = op.target.el
    if (typeof id !== 'string' || !id || id.length > 256 || ids.has(id) || !isDeepStrictEqual(op[field], patch)) return false
    ids.add(id)
    return true
  })
}
