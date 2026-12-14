import type PdfKit from 'pdfkit'
import { graphemes } from '@genoffice/pptx-render'
import type { NodeRaster } from '../../../slides/src/renderer/export-svg'

/** The bitmap carries the original ink. Distinct empty glyphs let PDFKit emit a
 * ToUnicode map even for characters which none of the available font files cover. */
async function searchFont(chars: Set<string>): Promise<ArrayBuffer> {
  const { Font, Glyph, Path } = await import('opentype.js')
  const glyphs = [new Glyph({ name: '.notdef', advanceWidth: 1000, path: new Path() })]
  for (const char of chars) {
    const unicode = char.codePointAt(0)!
    glyphs.push(
      new Glyph({
        name: 'u' + unicode.toString(16),
        unicode,
        advanceWidth: 1000,
        path: new Path(),
      }),
    )
  }
  return new Font({
    familyName: 'GenOffice Search Text',
    styleName: 'Regular',
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyphs,
  }).toArrayBuffer()
}

// Font shaping can consume a variation selector or turn a joiner into a space.
// Give such graphemes individual glyphs and record their full source strings in ToUnicode.
const needsAlias =
  /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Default_Ignorable_Code_Point}\u{F0000}-\u{10FFFF}]/u

function encodeSearchText(text: string, aliases: Map<string, string>) {
  if (!needsAlias.test(text)) return text
  const alias = (source: string) => {
    let token = aliases.get(source)
    if (!token) {
      if (aliases.size >= 65534) throw Error('Too many distinct PDF search glyphs')
      token = String.fromCodePoint(0xf0000 + aliases.size)
      aliases.set(source, token)
    }
    return token
  }
  let encoded = ''
  for (const segment of graphemes(text)) {
    // A CMap destination string is limited to 512 bytes of UTF-16.
    if (!needsAlias.test(segment)) encoded += segment
    else if (segment.length <= 256) encoded += alias(segment)
    else encoded += Array.from(segment, alias).join('')
  }
  return encoded
}

export async function rasterizeTextObjects(
  doc: InstanceType<typeof PdfKit>,
  objects: Element[],
  rasterNode: (index: number) => Promise<NodeRaster | null>,
  fontId: string,
  signal: AbortSignal,
): Promise<void> {
  const aliases = new Map<string, string>()
  const chars = new Set<string>()
  const measure = document.createElement('canvas').getContext('2d')
  let rasterChars = 0
  for (const group of objects) {
    const raster = await rasterNode(Number(group.getAttribute('data-slide-node')))
    signal.throwIfAborted()
    if (!raster) {
      group.remove()
      continue
    }
    rasterChars += raster.href.length
    if (rasterChars > 64 * 1024 * 1024)
      throw Error('Slide object images exceed the PDF export limit')
    const image = group.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'image')
    image.setAttribute('href', raster.href)
    image.setAttribute('x', String(raster.x))
    image.setAttribute('y', String(raster.y))
    image.setAttribute('width', String(raster.w))
    image.setAttribute('height', String(raster.h))
    image.setAttribute('preserveAspectRatio', 'none')
    group.before(image)

    // Keep text in its original reading order and transformed coordinate space.
    // Drop other paint operations from this group because the bitmap includes them.
    for (const decoration of group.querySelectorAll('[aria-hidden="true"]')) decoration.remove()
    for (const element of Array.from(group.querySelectorAll('*')).reverse()) {
      if (element.localName !== 'text') {
        if (!element.childElementCount) element.remove()
        continue
      }
      const text = element.textContent ?? ''
      const encoded = encodeSearchText(text, aliases)
      for (const char of encoded) chars.add(char)
      if (chars.size >= 65535) throw Error('Too many distinct PDF search glyphs')
      element.textContent = encoded
      let advance = Number(
        element.getAttribute('textLength') || element.getAttribute('data-advance'),
      )
      if (!advance && measure) {
        measure.font = [
          element.getAttribute('font-style') || 'normal',
          element.getAttribute('font-weight') || 'normal',
          (element.getAttribute('font-size') || '16') + 'px',
          element.getAttribute('font-family') || 'sans-serif',
        ].join(' ')
        advance = measure.measureText(text).width
      }
      if (advance > 0) {
        element.setAttribute('textLength', String(advance))
        element.setAttribute('lengthAdjust', 'spacingAndGlyphs')
      }
      element.setAttribute('font-family', fontId)
      element.setAttribute('text-decoration', 'none')
    }
  }
  if (!chars.size) return
  doc.registerFont(fontId, await searchFont(chars))
  if (aliases.size) {
    // PDFKit uses the subset glyph id as the index in its ToUnicode table.
    const { _font } = doc.font(fontId) as InstanceType<typeof PdfKit> & {
      _font: { encode(text: string): [string[], unknown]; unicode: number[][] }
    }
    for (const [source, token] of aliases) {
      const [[glyph]] = _font.encode(token)
      _font.unicode[parseInt(glyph, 16)] = Array.from(source, (char) => char.codePointAt(0)!)
    }
  }
}
