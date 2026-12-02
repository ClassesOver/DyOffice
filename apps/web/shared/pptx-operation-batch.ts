import {isDeepStrictEqual} from 'node:util'

export const MAX_RENDER_SLIDES = 200
export const PPTX_OPERATION_BYTES = 256 * 1024

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Deck-wide commands and selection formatting can exceed the ordinary batch count.
 * The complete transaction still shares the request byte budget. */
export function withinPptxBatchLimit(ops: readonly unknown[], isolation?: 'atomic' | 'per_op'): boolean {
  if (ops.length <= 100) return true
  if (ops.length <= MAX_RENDER_SLIDES && ops.every(op => record(op) && (op.op === 'setTransition' || op.op === 'setAdvanceTime'))) return true

  const first = ops[0]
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
