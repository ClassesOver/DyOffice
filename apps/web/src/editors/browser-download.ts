import { fitPortableStem } from '../../../../packages/ui/src/export-image-names'

export function browserFileNameStem(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\p{Cs}]/gu, '_').replace(/^[.\s]+|[.\s]+$/g, '') || fallback
}

export function browserFileName(value: string, fallback: string): string {
  return browserFileNameStem(value.slice(0, 180), fallback)
}

export function browserExportStemForSuffix(value: string, fallback: string, suffix: string): string {
  return fitPortableStem(browserFileNameStem(value, fallback), suffix)
}

/** Preserve an embedded file's extension when fitting its name to disk. */
export function browserAttachmentFileName(value: string): string {
  const name = browserFileNameStem(value, 'attachment')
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
  const name = browserFileNameStem(fullName, fallback + '.pdf')
  return fitPortableStem(name.slice(0, -4) || fallback, '.pdf') + '.pdf'
}

export function downloadBrowserFile(blob: Blob, name: string): void {
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.download = name
    link.hidden = true
    document.body.append(link)
    link.click()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0)
    link.remove()
  }
}

export function decodeBrowserBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}
