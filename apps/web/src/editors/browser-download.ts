import { fitExportStem } from '../../../../packages/ui/src/export-image-names'

export function browserFileNameStem(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\p{Cs}]/gu, '_').replace(/^[.\s]+|[.\s]+$/g, '') || fallback
}

export function browserFileName(value: string, fallback: string): string {
  return browserFileNameStem(value.slice(0, 180), fallback)
}

function fitPortableStem(stem: string, suffix: string): string {
  const portable = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? '_' + stem : stem
  return fitExportStem(portable, suffix)
}

export function browserExportStem(value: string, fallback: string, suffix: string): string {
  return fitPortableStem(browserFileNameStem(value, fallback), suffix)
}

/** Preserve an embedded file's extension when fitting its name to disk. */
export function browserAttachmentFileName(value: string): string {
  const name = browserFileNameStem(value.replace(/[\u202a-\u202e\u2066-\u2069]/gu, '_'), 'attachment')
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    const extension = name.slice(dot)
    const stem = fitPortableStem(name.slice(0, dot), extension)
    if (stem) return stem + extension
  }
  return fitPortableStem(name, '')
}

export function browserPdfFileName(value: string, fallback: string): string {
  const fullName = /\.pdf$/i.test(value) ? value : value + '.pdf'
  const name = browserFileNameStem(fullName.replace(/[\u202a-\u202e\u2066-\u2069]/gu, '_'), fallback + '.pdf')
  return fitPortableStem(name.slice(0, -4) || fallback, '.pdf') + '.pdf'
}

export function downloadBrowserFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.hidden = true
  document.body.append(link)
  try { link.click() }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0) }
}

export function decodeBrowserBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}
