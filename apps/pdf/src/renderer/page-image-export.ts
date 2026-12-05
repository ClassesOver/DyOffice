import type { PDFDocumentProxy } from 'pdfjs-dist'
import { MAX_PAGE_RENDER_PIXELS } from './view-config'

export type PdfImageFormat = 'png' | 'jpg'
export type PdfPageImageWriter = (
  baseName: string, format: PdfImageFormat, pageNumbers: readonly number[], pages: AsyncIterable<Blob>,
) => Promise<string>

export type PdfHostImageFolder = {
  labels: Record<PdfImageFormat, string>
  run(render: (write: PdfPageImageWriter) => Promise<void>): Promise<void>
}

/** Render at 150 DPI. Encoding finishes before the raster is released and the page is yielded. */
export async function* renderPdfPageImages<T>(
  doc: PDFDocumentProxy, pageNumbers: readonly number[], browser: boolean,
  encode: (canvas: HTMLCanvasElement) => T | Promise<T>,
): AsyncGenerator<T> {
  const canvas = document.createElement('canvas')
  for (const number of pageNumbers) {
    const page = await doc.getPage(number)
    const scale = 150 / 72
    let viewport = page.getViewport({scale})
    if (browser) {
      const {width, height} = viewport
      const area = width * height
      if (width <= 0 || height <= 0 || !Number.isFinite(area)) throw Error('PDF page has invalid dimensions for image export.')
      // Preserve A0 at full resolution and fit oversized drawings within browser canvas limits.
      const factor = Math.min(1, Math.sqrt(MAX_PAGE_RENDER_PIXELS / area), 16_384 / Math.max(width,height))
      if (factor < 1) viewport = page.getViewport({scale:scale * factor})
    }
    let image: T
    try {
      canvas.width = Math.max(1,Math.floor(viewport.width))
      canvas.height = Math.max(1,Math.floor(viewport.height))
      await page.render({canvas,viewport}).promise
      image = await encode(canvas)
    } finally {
      canvas.width = 0
      canvas.height = 0
    }
    yield image
  }
}
