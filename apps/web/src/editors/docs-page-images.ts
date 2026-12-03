import { writePageImageFolder } from './page-image-folder'
import JSZip from 'jszip'
import { createContext, destroyContext, domToBlob } from 'modern-screenshot'
import { exportImageArchiveName, exportImageNames } from '../../../../packages/ui/src/export-image-names'
import { bytesBase64 } from '../../../../packages/browser-host/src/analysis-image'
import blankFont from '../../../docs/src/renderer/fonts/GenOfficePUABlank.woff2?inline'
import type { BrowserImageExport } from '../../../docs/src/renderer/browser-page-export'
import { browserFileNameStem, downloadBrowserFile } from './browser-download'

// Apply the renderer's print-only rules inside the existing sheets. The outer
// toolbar, scroll position and editor retain their normal screen layout.
function previewPrintStyle(doc: Document): HTMLStyleElement {
  const rules: string[] = []
  for (const sheet of doc.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (rule instanceof CSSMediaRule && rule.conditionText === 'print') {
        for (const nested of rule.cssRules) rules.push(nested.cssText)
      }
    }
  }
  const style = doc.createElement('style')
  style.textContent = `@scope (.pv-page) { ${rules.join('\n')} }`
  return style
}

export async function exportDocsPageImages(
  folder: {directory: FileSystemDirectoryHandle; language: 'en' | 'zh'} | undefined,
  ...[pages, name, fonts, strutFaces, active]: Parameters<BrowserImageExport>
): Promise<string> {
  const base = browserFileNameStem(name.replace(/\.docx$/i, ''), 'Document')
  const names = exportImageNames(base, pages.length, 'png')
  const preview = pages[0]?.closest('.pagination-preview')
  if (!preview) throw new Error('No pages available to export.')
  const doc = preview.ownerDocument
  const current = preview.getElementsByClassName('pv-page')
  let pageIndex = 0
  const check = () => {
    if (!active() || !preview.isConnected) throw new Error('Document closed during export.')
    if (current.length !== pages.length || current[pageIndex] !== pages[pageIndex]) {
      throw new Error('Pagination changed during export.')
    }
  }
  check()
  const printStyle = previewPrintStyle(doc)
  // Buffer-backed DOCX fonts are registered with the live document via
  // FontFace and need an explicit face inside the isolated rasterization SVG.
  const embedded = (fonts ?? []).map(font => {
    const family = CSS.escape(font.family)
    return `@font-face {font-family:${family};font-weight:${font.bold ? 700 : 400};font-style:${font.italic ? 'italic' : 'normal'};src:url(data:font/sfnt;base64,${bytesBase64(font.data)})}`
  }).join('\n')
  // Word's per-paragraph East Asian line metrics also use programmatic faces.
  const struts = strutFaces
    .map(face => `@font-face {font-family:${CSS.escape(face.family)};src:url("${blankFont}");ascent-override:${face.ascentOverride};descent-override:${face.descentOverride};line-gap-override:${face.lineGapOverride}}`)
    .join('\n')
  const privateFonts = embedded + struts
  async function* rasterize() {
    for (const [index, page] of pages.entries()) {
      pageIndex = index
      check()
      const width = Math.round(parseFloat(page.style.width) * 2) / 2
      const height = Math.round(parseFloat(page.style.height) * 2) / 2
      const context = await createContext(page, {
        width, height, scale: 2, type: 'image/png',
        style: {position: 'relative', margin: '0', boxShadow: 'none', width: width+'px', height: height+'px'},
        fetch: {requestInit: {credentials: 'same-origin', redirect: 'error'}},
        onCreateForeignObjectSvg(svg) {
          if (!privateFonts) return
          const style = doc.createElementNS(svg.namespaceURI, 'style')
          style.textContent = privateFonts
          svg.prepend(style)
        },
      })
      // The rasterizer can substitute a blank image on a resource error.
      // Reject the page before it reaches either export destination.
      let failed = false
      context.log.warn = () => { failed = true }
      let png: Blob
      try {
        png = await domToBlob(context)
        if (failed) throw new Error(`Could not render page ${index + 1}.`)
      } finally {
        destroyContext(context)
      }
      yield png
    }
  }
  doc.head.append(printStyle)
  try {
    await doc.fonts.ready
    if (folder) return await writePageImageFolder(folder.directory, names, rasterize(), check, folder.language)
    const archive = new JSZip()
    let index = 0
    for await (const png of rasterize()) archive.file(names[index++]!, await png.arrayBuffer())
    const filename = exportImageArchiveName(base, 'png')
    const blob = await archive.generateAsync({type: 'blob', compression: 'STORE'})
    check()
    if (pages.some((page, i) => page !== current[i])) throw new Error('Pagination changed during export.')
    downloadBrowserFile(blob, filename)
    return filename
  } finally {
    printStyle.remove()
  }
}
