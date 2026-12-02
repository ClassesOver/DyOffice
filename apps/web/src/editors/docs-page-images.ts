import JSZip from 'jszip'
import { createContext, destroyContext, domToBlob } from 'modern-screenshot'
import { bytesBase64 } from '../../../../packages/browser-host/src/analysis-image'
import blankFont from '../../../docs/src/renderer/fonts/GenOfficePUABlank.woff2?inline'
import { GRID_STRUT_FAMILY } from '../../../docs/src/renderer/text-layout/strut-face'
import type { BrowserImageExport } from '../../../docs/src/renderer/file-actions'
import { browserFileName, downloadBrowserFile } from './browser-download'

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

export const downloadDocsPageImages: BrowserImageExport = async (pages, name, fonts, active) => {
  const base = browserFileName(name.replace(/\.docx$/i, ''), 'Document')
  const filename = `${base}-png.zip`
  const archive = new JSZip()
  const preview = pages[0]?.closest('.pagination-preview')
  if (!preview) throw new Error('No pages available to export.')
  const doc = preview.ownerDocument
  const check = () => {
    if (!active() || !preview.isConnected) throw new Error('Document closed during export.')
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
  const struts = Array.from(doc.fonts)
    .filter(face => face.family.startsWith(GRID_STRUT_FAMILY + ' '))
    .map(face => `@font-face {font-family:${CSS.escape(face.family)};src:url("${blankFont}");ascent-override:${face.ascentOverride};descent-override:${face.descentOverride};line-gap-override:${face.lineGapOverride}}`)
    .join('\n')
  const privateFonts = embedded + struts
  doc.head.append(printStyle)
  try {
    await doc.fonts.ready
    for (const [index, page] of pages.entries()) {
      check()
      if (!page.isConnected) throw new Error('Pagination changed during export.')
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
      // Surface the failed page before publishing a partial archive.
      let failed = false
      context.log.warn = () => { failed = true }
      try {
        const png = await domToBlob(context)
        if (failed) throw new Error(`Could not render page ${index + 1}.`)
        archive.file(`${base}-${String(index + 1).padStart(pages.length >= 100 ? 3 : 2, '0')}.png`, await png.arrayBuffer())
      } finally {
        destroyContext(context)
      }
    }
    const blob = await archive.generateAsync({type: 'blob', compression: 'STORE'})
    check()
    const current = preview.querySelectorAll('.pv-page')
    if (current.length !== pages.length || pages.some((page, i) => page !== current[i])) {
      throw new Error('Pagination changed during export.')
    }
    downloadBrowserFile(blob, filename)
    return filename
  } finally {
    printStyle.remove()
  }
}
