import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { listEmbeddedFonts, type EmbeddedFontStyle, type OpenedPptx } from '@genoffice/pptx-engine'
import {
  OpentypeMetrics,
  parseEmbeddedFontMetrics,
  type OpentypeFontLike,
  type RunStyle,
} from '@genoffice/pptx-render'
import {
  WEB_EMBEDDED_FONT_LIMITS,
  type SlidesEmbeddedTypeface,
} from '../../../../slides/src/shared/embedded-font-limits'
import {
  embeddedFontStyle,
  matchingEmbeddedFaces,
} from '../../../../slides/src/shared/embedded-font-style'
import { prepareFaceMetrics, wrapSafeAdvance } from '../../../../slides/src/shared/opentype-metrics'

const carlitoFamilies = new Set(['calibri', 'calibri light', 'carlito', 'carlito go'])
const carlitoFiles = {
  regular: 'Carlito-Regular.ttf',
  bold: 'Carlito-Bold.ttf',
  italic: 'Carlito-Italic.ttf',
  boldItalic: 'Carlito-BoldItalic.ttf',
} as const
const bundled = new Map<EmbeddedFontStyle, OpentypeFontLike | undefined>()

// These four immutable assets also back the slide canvas and the exported pages.
function bundledCarlito(style: EmbeddedFontStyle) {
  if (!bundled.has(style)) {
    const url = new URL(
      '../../../../../packages/ui/src/fonts/' + carlitoFiles[style],
      import.meta.url,
    )
    let font: OpentypeFontLike | undefined
    try {
      const parsed = parseEmbeddedFontMetrics(readFileSync(url))
      if (parsed) font = prepareFaceMetrics(parsed, 'Carlito GO')
    } catch {
      /* Missing packaged font: use the normal layout fallback. */
    }
    bundled.set(style, font)
  }
  return bundled.get(style)
}

const familyKey = (family: string) => family.trim().toLowerCase()

export function readPresentationFonts(state: OpenedPptx) {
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
    styles.set(face.style, wrapSafeAdvance(font, 'shaped'))
    families.set(family, styles)
    const id = createHash('sha256')
      .update(JSON.stringify([family, bold, italic]))
      .update(face.sfnt)
      .digest('hex')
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
  function isBundled(family: string) {
    return carlitoFamilies.has(family) && !families.has(family)
  }
  const metrics = Object.assign(
    new OpentypeMetrics((style) => {
      const family = familyKey(style.fontFamily)
      const key = embeddedFontStyle(style.bold, style.italic)
      return isBundled(family) ? bundledCarlito(key) : families.get(family)?.get(key)
    }),
    {
      displayFamily(style: RunStyle) {
        const family = familyKey(style.fontFamily)
        return isBundled(family) && bundledCarlito(embeddedFontStyle(style.bold, style.italic))
          ? 'Carlito GO'
          : style.fontFamily
      },
    },
  )
  return { metrics, faces }
}
