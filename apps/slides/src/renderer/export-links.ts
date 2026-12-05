/**
 * PDF link annotations for slide elements and text runs. The print window and
 * direct PDF writer use the same page rectangles and destinations for both
 * vector and raster slide content.
 */
import { Transform } from 'konva/lib/Util'
import { boxPivotProps } from './konva-adapter'
import type { RenderNode, RenderSlide } from '@genoffice/pptx-render'
import type { ExportPdfLink, LinkTargetOp } from '../shared/ipc'
import { safeExternalUrl } from '@genoffice/electron-utils/safe-external-url'
import { DECK_LINK_PROTOCOLS } from '../shared/run-link'

interface TargetRect {
  x: number
  y: number
  w: number
  h: number
  target: LinkTargetOp
}

interface Bounds {
  x: number
  y: number
  w: number
  h: number
}

/** Clip a rect to bounds; null when nothing visible remains. */
function clipRect(r: Bounds, b: Bounds): Bounds | null {
  const x1 = Math.max(r.x, b.x)
  const y1 = Math.max(r.y, b.y)
  const x2 = Math.min(r.x + r.w, b.x + b.w)
  const y2 = Math.min(r.y + r.h, b.y + b.h)
  if (!(x2 - x1 > 0) || !(y2 - y1 > 0)) return null
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

/**
 * All linked rectangles of one slide in px, bottom-to-top z-order (the DOM
 * overlay stacks later anchors on top, matching the show's topmost-wins hit
 * test). Element rects come before the element's own run rects so a run link
 * inside a linked shape stays clickable (more specific beats whole-element).
 */
export function collectSlideLinkRects(
  slide: RenderSlide,
  links: ReadonlyMap<string, LinkTargetOp>,
  runLinks: ReadonlyMap<string, LinkTargetOp>,
): TargetRect[] {
  const out: TargetRect[] = []
  const page = { x: 0, y: 0, w: slide.widthPx, h: slide.heightPx }
  function walk(nodes: readonly RenderNode[], parent: Transform, flipH: boolean, flipV: boolean) {
    for (const node of nodes) {
      const { box } = node
      const pivot = boxPivotProps(box)
      const transform = parent.copy().translate(pivot.x, pivot.y)
      if (pivot.rotation) transform.rotate((pivot.rotation * Math.PI) / 180)
      transform.scale(pivot.scaleX, pivot.scaleY).translate(-pivot.offsetX, -pivot.offsetY)
      const mirroredX = flipH !== !!box.flipH
      const mirroredY = flipV !== !!box.flipV
      const local = { x: 0, y: 0, w: box.w, h: box.h }
      function push(rect: Bounds, target: LinkTargetOp) {
        // Project the rectangle's two axes onto the page axes, as PDF /Rect requires.
        const [a, b, c, d] = transform.getMatrix()
        const center = transform.point({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 })
        const w = Math.abs(a!) * rect.w + Math.abs(c!) * rect.h
        const h = Math.abs(b!) * rect.w + Math.abs(d!) * rect.h
        const bounds = clipRect({ x: center.x - w / 2, y: center.y - h / 2, w, h }, page)
        if (bounds) out.push({ ...bounds, target })
      }
      const target = links.get(node.sourceId)
      if (target) push(local, target)
      // StaticNode paints group children beyond the group box.
      if (node.type === 'group') walk(node.children, transform, mirroredX, mirroredY)
      const text = node.type === 'text' || node.type === 'shape' ? node.text : undefined
      if (!text || !runLinks.size) continue
      let para = -1
      for (const line of text.lines) {
        if (line.paraStart !== false) para++
        for (const run of line.runs) {
          if (run.srcRunIdx == null) continue
          const link = runLinks.get(`${node.sourceId}:${para}:${run.srcRunIdx}`)
          if (!link) continue
          const rect = clipRect(
            {
              x: text.insets.l + run.x,
              y: text.insets.t + line.top,
              w: run.widthPx,
              h: line.height,
            },
            local,
          )
          if (!rect) continue
          // The renderer counter-flips text so it remains readable in mirrored shapes/groups.
          if (mirroredX) rect.x = box.w - rect.x - rect.w
          if (mirroredY) rect.y = box.h - rect.y - rect.h
          push(rect, link)
        }
      }
    }
  }
  walk(slide.nodes, new Transform(), false, false)
  return out
}

/**
 * Resolve a link target to the export HTML href: URLs pass through, slide
 * jumps and navigation actions become in-document page anchors ("#pgN", the
 * id scheme of main/pdf-export.ts). Null = the link has no PDF meaning
 * (jump to a hidden page, end-show, last-slide-viewed) and is dropped —
 * matching the show's skip semantics for hidden pages.
 */
export function exportLinkHref(
  target: LinkTargetOp,
  page: number,
  pageOfModelIndex: ReadonlyMap<number, number>,
  pageCount: number,
): string | null {
  const anchor = (p: number): string | null => (p >= 0 && p < pageCount ? `#pg${p + 1}` : null)
  if (target.kind === 'url')
    return safeExternalUrl(target.url, { allowedProtocols: DECK_LINK_PROTOCOLS })
  if (target.kind === 'slide') {
    const p = pageOfModelIndex.get(target.slideIndex)
    return p == null ? null : anchor(p)
  }
  switch (target.action) {
    case 'nextslide':
      return anchor(page + 1)
    case 'previousslide':
      return anchor(page - 1)
    case 'firstslide':
      return anchor(0)
    case 'lastslide':
      return anchor(pageCount - 1)
    default:
      return null
  }
}

/**
 * Per-page clickable overlays for the PDF export payload: rects as fractions
 * of the page box (the print window scales pages to physical inches, so px
 * would be meaningless there), hrefs fully resolved.
 */
export function collectExportPdfLinks(
  visible: readonly RenderSlide[],
  linkLists: ReadonlyArray<ReadonlyArray<{ sourceId: string; target: LinkTargetOp }>>,
  runLinkLists: ReadonlyArray<
    ReadonlyArray<{ sourceId: string; paraIndex: number; runIndex: number; target: LinkTargetOp }>
  >,
  pageOfModelIndex: ReadonlyMap<number, number>,
): ExportPdfLink[][] {
  return visible.map((slide, page) => {
    const links = new Map((linkLists[page] ?? []).map((l) => [l.sourceId, l.target] as const))
    const runLinks = new Map(
      (runLinkLists[page] ?? []).map(
        (l) => [`${l.sourceId}:${l.paraIndex}:${l.runIndex}`, l.target] as const,
      ),
    )
    if (!links.size && !runLinks.size) return []
    const out: ExportPdfLink[] = []
    for (const r of collectSlideLinkRects(slide, links, runLinks)) {
      const href = exportLinkHref(r.target, page, pageOfModelIndex, visible.length)
      if (!href) continue
      if (!(slide.widthPx > 0) || !(slide.heightPx > 0)) continue
      out.push({
        x: r.x / slide.widthPx,
        y: r.y / slide.heightPx,
        w: r.w / slide.widthPx,
        h: r.h / slide.heightPx,
        href,
      })
    }
    return out
  })
}
