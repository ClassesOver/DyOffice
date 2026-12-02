import { fitExportStem } from '../../../../packages/ui/src/export-image-names'

export function browserFileNameStem(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\p{Cs}]/gu, '_').replace(/^[.\s]+|[.\s]+$/g, '') || fallback
}

export function browserFileName(value: string, fallback: string): string {
  return browserFileNameStem(value.slice(0, 180), fallback)
}

export function browserExportStem(value: string, fallback: string, suffix: string): string {
  const stem = browserFileNameStem(value, fallback)
  const portable = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? '_' + stem : stem
  return fitExportStem(portable, suffix)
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
