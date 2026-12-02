import PdfKit from 'pdfkit'
import { indexFontFamilies } from '@genoffice/pptx-engine/font-family'
import type { NodeRaster } from '../../../slides/src/renderer/export-svg'
import drawSvg from 'svg-to-pdfkit'
import { decodeBrowserBase64 } from './browser-download'

type Face = { bold: boolean; italic: boolean; source: string }
type PdfWriter = InstanceType<typeof PdfKit>

function familyName(name: string): string {
  return name
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .toLowerCase()
}

// The desktop SVG exporter supplies these embedded and bundled faces as data URLs.
function readFaces(css: string) {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  const families = new Map<string, Face[]>()
  for (const rule of Array.from(sheet.cssRules)) {
    if (!(rule instanceof CSSFontFaceRule)) continue
    const style = rule.style
    const source = /url\(\s*['"]?(data:[^)'"]+)/.exec(style.getPropertyValue('src'))?.[1]
    if (!source) continue
    const family = familyName(style.fontFamily)
    const faces = families.get(family) ?? []
    faces.push({
      source,
      bold: /^(?:bold|[6-9]00)$/.test(style.fontWeight),
      italic: style.fontStyle === 'italic',
    })
    families.set(family, faces)
  }
  return indexFontFamilies(families)
}

const cjkFallback = new URL(
  '../../../docs/src/renderer/fonts/NotoSansCJKsc-Regular-subset.woff2',
  import.meta.url,
).href

function latinSubstitute(families: string[], bold: boolean, italic: boolean): Face {
  let family = 'Sans'
  for (const familyName of families) {
    const name = familyName.normalize('NFKC')
    if (/^(times new roman|times|liberation serif|serif)$/.test(name)) family = 'Serif'
    else if (/^(courier new|courier|liberation mono|monospace)$/.test(name)) family = 'Mono'
    else if (!/^(arial|helvetica|liberation sans|sans-serif|system-ui)$/.test(name)) continue
    break
  }
  const style = (bold ? 'Bold' : '') + (italic ? 'Italic' : '') || 'Regular'
  const source = new URL(
    `../../../docs/src/renderer/fonts/Liberation${family}-${style}.ttf`,
    import.meta.url,
  ).href
  return { source, bold, italic }
}

function covers(doc: PdfWriter, text: string): boolean {
  // PDFKit's embedded font wraps fontkit. Detect .notdef before serializing a page.
  const current = (
    doc as PdfWriter & {
      _font: { font: { hasGlyphForCodePoint(code: number): boolean } }
    }
  )._font.font
  return Array.from(text).every((char) => current.hasGlyphForCodePoint(char.codePointAt(0)!))
}

export function createSlideVectorWriter(css: string, signal: AbortSignal) {
  const facesFor = readFaces(css)
  const loaded = new Map<string, Promise<ArrayBuffer>>()
  function fontBytes(source: string) {
    const cached = loaded.get(source)
    if (cached) return cached
    const bytes = source.startsWith('data:')
      ? Promise.resolve(decodeBrowserBase64(source.slice(source.indexOf(',') + 1)).buffer)
      : fetch(source, { signal }).then((response) => {
          if (!response.ok) throw Error('Could not load slide font')
          return response.arrayBuffer()
        })
    loaded.set(source, bytes)
    return bytes
  }

  return async (
    svg: string,
    width: number,
    height: number,
    widthPx: number,
    heightPx: number,
    rasterNode?: (index: number) => Promise<NodeRaster | null>,
  ) => {
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    if (!(root instanceof SVGSVGElement)) throw Error('Invalid slide SVG')
    const doc = new PdfKit({ size: [width, height], margin: 0, font: '' })
    const registered = new Map<string, string>()
    const selected = new Map<string, Pick<Face, 'bold' | 'italic'>>()
    async function chooseFont(element: SVGTextElement): Promise<string> {
      signal.throwIfAborted()
      const text = element.textContent ?? ''
      const families = (element.getAttribute('font-family') ?? '').split(',').map(familyName)
      const bold = /^(?:bold|[6-9]00)$/.test(element.getAttribute('font-weight') ?? '')
      const italic = element.getAttribute('font-style') === 'italic'
      const candidates = families.flatMap((family) =>
        (facesFor(family) ?? [])
          .slice()
          .sort(
            (a, b) =>
              Number(b.bold === bold) +
              Number(b.italic === italic) -
              Number(a.bold === bold) -
              Number(a.italic === italic),
          ),
      )
      candidates.push(latinSubstitute(families, bold, italic), {
        source: cjkFallback,
        bold: false,
        italic: false,
      })
      for (const face of candidates) {
        let id = registered.get(face.source)
        if (!id) {
          id = 'F' + registered.size
          doc.registerFont(id, await fontBytes(face.source))
          registered.set(face.source, id)
        }
        doc.font(id)
        if (!covers(doc, text)) continue
        selected.set(id, face)
        return id
      }
      throw Error('The slide uses glyphs outside its PDF fonts')
    }

    const rasterObjects: Element[] = []
    for (const group of root.children) {
      if (
        rasterNode &&
        group.hasAttribute('data-slide-node') &&
        group.querySelector(
          '[filter],[paint-order],[style*="mix-blend-mode"],[direction="rtl"],[aria-hidden="true"]',
        )
      ) {
        rasterObjects.push(group)
        continue
      }
      const texts = group.querySelectorAll('text')
      const ids: string[] = []
      try {
        for (const element of texts) ids.push(await chooseFont(element))
      } catch (error) {
        signal.throwIfAborted()
        if (!rasterNode || !group.hasAttribute('data-slide-node')) throw error
        rasterObjects.push(group)
        continue
      }
      texts.forEach((element, i) => element.setAttribute('font-family', ids[i]))
    }
    if (rasterObjects.length && rasterNode) {
      const { rasterizeTextObjects } = await import('./slides-pdf-raster-text')
      const id = 'GenOfficeSearchText'
      await rasterizeTextObjects(doc, rasterObjects, rasterNode, id, signal)
      // These glyphs have no outlines. All style, including bold and italic, is in the bitmap.
      selected.set(id, { bold: true, italic: true })
    }

    doc.scale(width / widthPx, height / heightPx)
    drawSvg(doc, root, 0, 0, {
      width: widthPx,
      height: heightPx,
      assumePt: true,
      fontCallback(id, bold, italic, options) {
        const face = selected.get(id)
        if (!face) throw Error('Missing slide font')
        options.fauxBold = bold && !face.bold
        options.fauxItalic = italic && !face.italic
        return id
      },
      imageCallback(url) {
        if (!/^data:image\/(?:png|jpeg);base64,/i.test(url))
          throw Error('Unsupported slide picture')
        return url
      },
      documentCallback() {
        throw Error('External slide graphics are unavailable')
      },
      warningCallback(message) {
        throw Error(message)
      },
    })
    const chunks: Uint8Array<ArrayBuffer>[] = []
    const result = new Promise<ArrayBuffer>((resolve, reject) => {
      doc.on('data', (chunk: Uint8Array<ArrayBuffer>) => chunks.push(chunk))
      doc.on('error', reject)
      doc.on('end', () => resolve(new Blob(chunks).arrayBuffer()))
    })
    doc.end()
    return result
  }
}
