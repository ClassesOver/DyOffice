export function browserFileName(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').slice(0, 180).replace(/^[.\s]+|[.\s]+$/g, '') || fallback
}

export type DownloadPlatform = {
  document: Pick<Document, 'createElement' | 'body'>
  url: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>
  schedule?: (callback: () => void) => unknown
}

export function downloadBrowserFile(
  blob: Blob,
  name: string,
  canOffer?: () => boolean,
  platform: DownloadPlatform = { document, url: URL },
): void {
  const schedule = platform.schedule ?? (callback => setTimeout(callback, 0))
  const url = platform.url.createObjectURL(blob)
  let link: HTMLAnchorElement | undefined
  try {
    if (canOffer && !canOffer()) return
    link = platform.document.createElement('a')
    link.href = url
    link.download = name
    link.hidden = true
    platform.document.body.append(link)
    link.click()
  } finally {
    link?.remove()
    schedule(() => platform.url.revokeObjectURL(url))
  }
}

/** Offer the exact server-confirmed revision; save/receipt checks belong to callers. */
export function downloadSavedRevision(mount: HTMLElement, fileId: string, revision: string, name: string): void {
  const anchor = mount.ownerDocument.createElement('a')
  anchor.href = `/api/v1/files/${fileId}/content?revision=${revision}&download=1`
  anchor.download = name
  anchor.hidden = true
  try {
    mount.append(anchor)
    anchor.click()
  } finally {
    anchor.remove()
  }
}

export function decodeBrowserBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}
