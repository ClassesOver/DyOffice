/** Display-size overrides for the pasted <img>: finite, clamped to 100000px. */
export function copyImageDisplaySize(meta: unknown): { width?: number; height?: number } {
  if (typeof meta !== 'string' || meta.length > 2048) return {}
  try {
    const parsed = JSON.parse(meta) as Record<string, unknown>
    const out: { width?: number; height?: number } = {}
    if (
      typeof parsed.imageWidthPx === 'number' &&
      Number.isFinite(parsed.imageWidthPx) &&
      parsed.imageWidthPx > 0
    ) {
      out.width = Math.min(Math.round(parsed.imageWidthPx), 100000)
    }
    if (
      typeof parsed.imageHeightPx === 'number' &&
      Number.isFinite(parsed.imageHeightPx) &&
      parsed.imageHeightPx > 0
    ) {
      out.height = Math.min(Math.round(parsed.imageHeightPx), 100000)
    }
    return out
  } catch {
    return {}
  }
}

/** Embed the original image so a paste into another document can resolve it. */
export function copyImageHtml(src: string, width: number, height: number, meta?: unknown): string {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const size = copyImageDisplaySize(meta)
  const attr = typeof meta === 'string' && meta.length <= 2048 ? ` data-image-meta="${escape(meta)}"` : ''
  return `<img src="${escape(src)}" width="${size.width ?? width}" height="${size.height ?? height}"${attr}>`
}
