import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  embeddedFontStyle,
  fontFamilyKey,
  indexFontFamilies,
  listEmbeddedFonts,
  matchingEmbeddedFaces,
  type EmbeddedFontStyle,
  type OpenedPptx,
} from '@genoffice/pptx-engine'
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
import { prepareFaceMetrics, wrapSafeAdvance } from '../../../../slides/src/shared/opentype-metrics'

const carlitoFamilies = new Set(['calibri', 'calibrilight', 'carlito', 'carlitogo'])
const carlitoFiles = {
  regular: 'Carlito-Regular.ttf',
  bold: 'Carlito-Bold.ttf',
  italic: 'Carlito-Italic.ttf',
  boldItalic: 'Carlito-BoldItalic.ttf',
} as const
// The standalone CommonJS session embeds the same assets via esbuild's binary loader.
const embeddedCarlito = {
  regular: () => require('../../../../../packages/ui/src/fonts/Carlito-Regular.ttf'),
  bold: () => require('../../../../../packages/ui/src/fonts/Carlito-Bold.ttf'),
  italic: () => require('../../../../../packages/ui/src/fonts/Carlito-Italic.ttf'),
  boldItalic: () => require('../../../../../packages/ui/src/fonts/Carlito-BoldItalic.ttf'),
} satisfies Record<EmbeddedFontStyle, () => Uint8Array>
const bundled = new Map<EmbeddedFontStyle, OpentypeFontLike | undefined>()

// These four immutable assets also back the slide canvas and the exported pages.
function bundledCarlito(style: EmbeddedFontStyle) {
  if (!bundled.has(style)) {
    let font: OpentypeFontLike | undefined
    try {
      const bytes = import.meta.url
        ? readFileSync(new URL('../../../../../packages/ui/src/fonts/' + carlitoFiles[style], import.meta.url))
        : embeddedCarlito[style]()
      const parsed = parseEmbeddedFontMetrics(bytes)
      if (parsed) font = prepareFaceMetrics(parsed, 'Carlito GO')
    } catch {
      /* Missing packaged font: use the normal layout fallback. */
    }
    bundled.set(style, font)
  }
  return bundled.get(style)
}

export function readPresentationFonts(state: OpenedPptx) {
  const faces: SlidesEmbeddedTypeface[] = []
  const families = new Map<string, { name: string; styles: Map<EmbeddedFontStyle, OpentypeFontLike> }>()
  for (const face of listEmbeddedFonts(state.archive, WEB_EMBEDDED_FONT_LIMITS)) {
    const bold = face.style === 'bold' || face.style === 'boldItalic'
    const italic = face.style === 'italic' || face.style === 'boldItalic'
    const family = face.typeface.trim().toLowerCase()
    const entry = families.get(family) ?? { name: face.typeface, styles: new Map<EmbeddedFontStyle, OpentypeFontLike>() }
    if (entry.styles.has(face.style)) continue
    const font = parseEmbeddedFontMetrics(face.sfnt)
    if (!font) continue
    entry.styles.set(face.style, wrapSafeAdvance(font, 'shaped'))
    families.set(family, entry)
    const id = createHash('sha256')
      .update(JSON.stringify([family, bold, italic]))
      .update(face.sfnt)
      .digest('hex')
    faces.push({ id, family: face.typeface, bold, italic, bytes: face.sfnt })
  }

  // Resolve all four run styles once per family before the per-glyph layout loop.
  for (const { styles } of families.values()) {
    const embedded = new Map(styles)
    for (const key of ['regular', 'bold', 'italic', 'boldItalic'] as const) {
      if (embedded.has(key)) continue
      const [font] = matchingEmbeddedFaces(embedded, key)
      if (font) styles.set(key, font)
    }
  }
  const embeddedFamily = indexFontFamilies(families)
  const isBundled = (family: string) => carlitoFamilies.has(fontFamilyKey(family))
  const metrics = Object.assign(
    new OpentypeMetrics((style) => {
      const key = embeddedFontStyle(style.bold, style.italic)
      const embedded = embeddedFamily(style.fontFamily)
      if (embedded) return embedded.styles.get(key)
      return isBundled(style.fontFamily) ? bundledCarlito(key) : undefined
    }),
    {
      displayFamily(style: RunStyle) {
        const embedded = embeddedFamily(style.fontFamily)
        if (embedded) return embedded.name
        return isBundled(style.fontFamily) && bundledCarlito(embeddedFontStyle(style.bold, style.italic))
          ? 'Carlito GO'
          : style.fontFamily
      },
    },
  )
  return { metrics, faces }
}
