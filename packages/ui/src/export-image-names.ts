/** Leave room in a 255-byte filename for the ASCII page or archive suffix. */
function imageExportStem(baseName: string, suffix: string): string {
  const budget = new Uint8Array(255 - suffix.length)
  const {read} = new TextEncoder().encodeInto(baseName, budget)
  return baseName.slice(0, read)
}

export function exportImageArchiveName(baseName: string, ext: 'png' | 'jpg'): string {
  const suffix = `-${ext}.zip`
  return imageExportStem(baseName, suffix) + suffix
}

/** Page order and padding shared by the desktop folder and Web archive exports. */
export function exportImageNames(baseName: string, count: number, ext: 'png' | 'jpg'): string[] {
  const pad = count >= 100 ? 3 : 2
  const pageNumber = (page: number) => String(page).padStart(pad, '0')
  const stem = imageExportStem(baseName, `-${pageNumber(count)}.${ext}`)
  return Array.from({length:Math.max(0,count)}, (_, index) =>
    `${stem}-${pageNumber(index + 1)}.${ext}`,
  )
}
