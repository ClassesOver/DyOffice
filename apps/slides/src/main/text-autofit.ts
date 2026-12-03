import { patchBodyPrAutofit, type Slide, type TextElement } from '@genoffice/pptx-engine'
import {
  EMU_PER_PX_96,
  layoutText,
  type FontMetricsProvider,
  type RenderNode,
  type RenderTextLayout,
  type Viewport,
} from '@genoffice/pptx-render'

/** Box width a nowrap body needs: widest laid-out line plus the insets (an empty body keeps the insets alone). */
function nowrapContentWidth(text: RenderTextLayout): number {
  let left = Infinity
  let right = -Infinity
  for (const line of text.lines)
    for (const run of line.runs) {
      left = Math.min(left, run.x)
      right = Math.max(right, run.x + run.widthPx)
    }
  const content = right > left ? right - left : 0
  return content + text.insets.l + text.insets.r
}

/** Persist the fitted geometry or font scale after a top-level text edit. Opening or
 * rendering a slide alone must honor the file's stored dimensions and scale. */
export function writeEditedTextAutofit(
  slide: Slide,
  el: TextElement,
  node: RenderNode,
  vp: Viewport,
  metrics: FontMetricsProvider,
): boolean {
  if (!el.text || (node.type !== 'shape' && node.type !== 'text') || !node.text) return false
  if (el.text.autofit === 'resize') {
    const text = node.text
    const needH = text.contentHeight + text.insets.t + text.insets.b
    const needW = !text.wrap && !text.vert ? nowrapContentWidth(text) : node.box.w
    if (Math.abs(needH - node.box.h) < 1 && Math.abs(needW - node.box.w) < 1) return false
    const { scale } = vp
    const toEmu = (px: number) => Math.max(Math.round((px / scale) * EMU_PER_PX_96), 1)
    // A nowrap box grows around its alignment: right-aligned text keeps the right edge, centered keeps the center
    const align = text.lines[0]?.align
    const shiftX =
      align === 'right' ? node.box.w - needW : align === 'center' ? (node.box.w - needW) / 2 : 0
    el.transform = {
      ...el.transform,
      offset: {
        ...el.transform.offset,
        x: el.transform.offset.x + Math.round((shiftX / scale) * EMU_PER_PX_96),
        cx: toEmu(needW),
        cy: toEmu(needH),
      },
    }
    el.dirtyTransform = true
    return true
  }
  if (el.text.autofit !== 'shrink') return false
  // The plain render honors the stored fontScale as-is (PowerPoint-on-open semantics);
  // after a text edit, re-run the layout with the autofit ladder enabled to find the
  // ratio PowerPoint would now use (still capped at the stored value).
  const refit = layoutText({
    body: el.text,
    boxWidthPx: node.box.w,
    boxHeightPx: node.box.h,
    metrics,
    vp,
    refitAutofit: true,
  })
  const effective = refit.fontScale
  const effectiveRed = refit.lnSpcReduction ?? 0
  if (
    Math.abs(effective - (el.text.fontScale ?? 1)) < 0.005 &&
    Math.abs(effectiveRed - (el.text.lnSpcReduction ?? 0)) < 0.005
  )
    return false
  el.text.fontScale = effective
  if (effectiveRed) el.text.lnSpcReduction = effectiveRed
  else delete el.text.lnSpcReduction
  el.anchor.originalXml = patchBodyPrAutofit(el.anchor.originalXml, effective, effectiveRed)
  slide.structureDirty = true
  return true
}
