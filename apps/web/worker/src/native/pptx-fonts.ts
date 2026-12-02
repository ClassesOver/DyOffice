import { createHash } from 'node:crypto'
import { listEmbeddedFonts, type EmbeddedFontStyle, type OpenedPptx } from '@genoffice/pptx-engine'
import { OpentypeMetrics, parseEmbeddedFontMetrics, type OpentypeFontLike } from '@genoffice/pptx-render'
import { WEB_EMBEDDED_FONT_LIMITS, type SlidesEmbeddedTypeface } from '../../../../slides/src/shared/embedded-font-limits'
import { embeddedFontStyle, matchingEmbeddedFaces } from '../../../../slides/src/shared/embedded-font-style'

const familyKey = (family: string) => family.trim().toLowerCase()

export function readEmbeddedTypefaces(state: OpenedPptx) {
  const faces: SlidesEmbeddedTypeface[] = []
  const families = new Map<string, Map<EmbeddedFontStyle, OpentypeFontLike>>()
  for (const face of listEmbeddedFonts(state.archive, WEB_EMBEDDED_FONT_LIMITS)) {
    const bold = face.style === 'bold' || face.style === 'boldItalic'
    const italic = face.style === 'italic' || face.style === 'boldItalic'
    const family = familyKey(face.typeface)
    const styles = families.get(family) ?? new Map<EmbeddedFontStyle, OpentypeFontLike>()
    if (styles.has(face.style)) continue
    const font = parseEmbeddedFontMetrics(face.sfnt)
    if (!font) continue
    styles.set(face.style, font)
    families.set(family, styles)
    const id = createHash('sha256').update(JSON.stringify([family, bold, italic])).update(face.sfnt).digest('hex')
    faces.push({ id, family: face.typeface, bold, italic, bytes: face.sfnt })
  }

  // Resolve all four run styles once per family before the per-glyph layout loop.
  for (const styles of families.values()) {
    const embedded = new Map(styles)
    for (const key of ['regular', 'bold', 'italic', 'boldItalic'] as const) {
      if (embedded.has(key)) continue
      const [font] = matchingEmbeddedFaces(embedded, key)
      if (font) styles.set(key, font)
    }
  }
  const metrics = families.size ? new OpentypeMetrics(style =>
    families.get(familyKey(style.fontFamily))?.get(embeddedFontStyle(style.bold, style.italic)),
  ) : undefined
  return { metrics, faces }
}
