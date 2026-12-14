import type { GradientFillPatch, StrokePatch } from '@genoffice/pptx-engine'
import type { EditFillOp, EditStrokeOp } from './ipc'

/** Convert the editor's gradient direction and focus into DrawingML units. */
export function shapeFillPatch(fill: EditFillOp['fill']): string | GradientFillPatch {
  if (typeof fill === 'string') return fill
  const g = fill.gradient
  const stops = g.stops?.length ? g.stops : [{ pos: 0, color: g.from }, { pos: 1, color: g.to }]
  const path = g.path ?? (g.radial ? 'circle' : undefined)
  if (!path) return { stops, angle: Math.round((g.angleDeg ?? 0) * 60000) }
  const center = g.center
  if (!center) return { stops, path }
  return { stops, path, fillTo: { l: center.x, t: center.y, r: 1 - center.x, b: 1 - center.y } }
}

export function shapeStrokePatch(stroke: EditStrokeOp['stroke']): StrokePatch | null {
  if (!stroke) return null
  const { widthPt, gradient, ...style } = stroke
  return {
    ...style,
    widthEmu: Math.round(widthPt * 12700),
    ...(gradient ? { gradient: { stops: gradient.stops, angle: Math.round(gradient.angleDeg * 60000) } } : {}),
  }
}
