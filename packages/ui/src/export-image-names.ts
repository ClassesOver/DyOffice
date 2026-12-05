/** Fit one filesystem component, reserving the extension or directory suffix. */
export function fitExportStem(baseName: string, suffix: string): string {
  const encoder = new TextEncoder()
  const budget = new Uint8Array(Math.max(0, 255 - encoder.encode(suffix).length))
  const {read} = encoder.encodeInto(baseName, budget)
  return baseName.slice(0, read)
}

export function fitPortableStem(stem: string, suffix: string): string {
  const portable = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? '_' + stem : stem
  return fitExportStem(portable, suffix)
}

export function exportImageArchiveName(baseName: string, ext: 'png' | 'jpg'): string {
  const suffix = `-${ext}.zip`
  return fitPortableStem(baseName, suffix) + suffix
}

/** The page or archive suffix follows the stem, so a final dot in the PDF stem is valid. */
export function pdfImageExportStem(baseName: string): string {
  return baseName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\p{Cs}]/gu, '_') || 'page'
}

/** PDF exports identify the original page even when only a subset is selected. */
export function exportPdfPageImageName(baseName: string, page: number, ext: 'png' | 'jpg'): string {
  const suffix = `-p${page}.${ext}`
  return fitPortableStem(baseName, suffix) + suffix
}

/** Page order and padding shared by the desktop folder and Web archive exports. */
export function exportImageNames(baseName: string, count: number, ext: 'png' | 'jpg'): string[] {
  const pad = count >= 100 ? 3 : 2
  const pageNumber = (page: number) => String(page).padStart(pad, '0')
  const stem = fitPortableStem(baseName, `-${pageNumber(count)}.${ext}`)
  return Array.from({length:Math.max(0,count)}, (_, index) =>
    `${stem}-${pageNumber(index + 1)}.${ext}`,
  )
}
