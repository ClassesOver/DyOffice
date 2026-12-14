/**
 * Offscreen rendering for export — draws each RenderSlide page into an offscreen Konva Stage
 * and exports high-resolution PNGs. Reuses SlideThumb (same rendering as the main canvas and
 * thumbnails), guaranteeing the export matches what the editor shows.
 */
import React from 'react'
import { createRoot } from 'react-dom/client'
import type Konva from 'konva'
import { Layer, Stage } from 'react-konva'
import type { RenderNode, RenderSlide } from '@genoffice/pptx-render'
import { SlideThumb } from './SlideThumb'
import { StaticNode } from './NodeBody'
import type { NodeRaster } from './export-svg'

/** Pixel ratio of the exported bitmap (2x hi-res, 1280 viewport width → 2560px PNG) */
const EXPORT_PIXEL_RATIO = 2

/**
 * Render each page to PNG base64 (without the data: prefix).
 * Reuse a single offscreen root page by page, grabbing each page as it's drawn, so the whole
 * deck never sits in memory at once.
 * pixelRatio 1 is enough for AI-vision screenshots (half the tokens of the 2x export default).
 */
export async function renderSlidesToPngBase64(
  slides: RenderSlide[],
  images: Map<string, HTMLImageElement>,
  pixelRatio: number = EXPORT_PIXEL_RATIO,
): Promise<string[]> {
  return renderSlidesToImageBase64(slides, images, { format: 'png', pixelRatio })
}

interface SlideImageOptions {
  format?: 'png' | 'jpg'
  pixelRatio?: number
  maxOutputChars?: number
  signal?: AbortSignal
}

export async function renderSlidesToImageBase64(
  slides: RenderSlide[],
  images: Map<string, HTMLImageElement>,
  opts: SlideImageOptions = {},
): Promise<string[]> {
  const pages: string[] = []
  for await (const page of renderSlideImagePages(slides, images, opts)) pages.push(page)
  return pages
}

/** Render on demand so folder exports can release each encoded page after writing it. */
export async function* renderSlideImagePages(
  slides: RenderSlide[],
  images: Map<string, HTMLImageElement>,
  opts: SlideImageOptions,
): AsyncGenerator<string> {
  const format = opts.format ?? 'png'
  const pixelRatio = opts.pixelRatio ?? EXPORT_PIXEL_RATIO
  // Offscreen container: mounted outside the body viewport (display:none would give the Konva canvas zero size, unusable)
  const container = document.createElement('div')
  container.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none;'
  document.body.appendChild(container)
  const root = createRoot(container)
  let encodedChars = 0
  try {
    for (const slide of slides) {
      opts.signal?.throwIfAborted()
      const stage = await new Promise<Konva.Stage>((resolve) => {
        root.render(
          <SlideThumb
            slide={slide}
            images={images}
            width={slide.widthPx}
            stageRef={(s) => s && resolve(s)}
          />,
        )
      })
      // Wait one frame for Konva to finish batchDraw, then capture
      await new Promise((r) => requestAnimationFrame(r))
      opts.signal?.throwIfAborted()
      let page: string
      if (format === 'jpg') {
        // Same pixel size as toDataURL with the same pixelRatio
        const src = stage.toCanvas({ pixelRatio })
        const flat = document.createElement('canvas')
        flat.width = src.width
        flat.height = src.height
        const ctx = flat.getContext('2d')
        if (!ctx) throw new Error('JPEG export: no 2d context')
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, flat.width, flat.height)
        ctx.drawImage(src, 0, 0)
        page = flat.toDataURL('image/jpeg', 0.92).replace(/^data:image\/jpeg;base64,/, '')
      } else {
        const dataUrl = stage.toDataURL({ mimeType: 'image/png', pixelRatio })
        page = dataUrl.replace(/^data:image\/png;base64,/, '')
      }
      encodedChars += page.length
      if (opts.maxOutputChars !== undefined && encodedChars > opts.maxOutputChars) {
        throw new Error('Slide image export exceeds the download size limit')
      }
      yield page
    }
  } finally {
    root.unmount()
    container.remove()
  }
}

/** Ink allowance around a node's box for shadows, glows and reflections (px). */
const NODE_RASTER_PAD = 48

/**
 * One top-level node alone on a transparent stage, cropped to its rotated bounds:
 * the vector export's fallback for effects SVG cannot express (WordArt warp).
 */
export async function rasterizeSlideNode(
  node: RenderNode,
  slide: RenderSlide,
  images: Map<string, HTMLImageElement>,
  pixelRatio: number = EXPORT_PIXEL_RATIO,
): Promise<NodeRaster | null> {
  const container = document.createElement('div')
  container.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none;'
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const stage = await new Promise<Konva.Stage>((resolve) => {
      root.render(
        <Stage
          width={slide.widthPx}
          height={slide.heightPx}
          listening={false}
          ref={(s) => {
            if (s) resolve(s)
          }}
        >
          <Layer listening={false}>
            <StaticNode node={node} images={images} />
          </Layer>
        </Stage>,
      )
    })
    await new Promise((r) => requestAnimationFrame(r))
    const b = stage.getLayers()[0].getClientRect()
    const x = Math.max(0, Math.floor(b.x - NODE_RASTER_PAD))
    const y = Math.max(0, Math.floor(b.y - NODE_RASTER_PAD))
    const w = Math.min(slide.widthPx, Math.ceil(b.x + b.width + NODE_RASTER_PAD)) - x
    const h = Math.min(slide.heightPx, Math.ceil(b.y + b.height + NODE_RASTER_PAD)) - y
    if (w < 1 || h < 1) return null
    const href = stage.toDataURL({ mimeType: 'image/png', pixelRatio, x, y, width: w, height: h })
    return { href, x, y, w, h }
  } finally {
    root.unmount()
    container.remove()
  }
}
