import type { OpentypeFontLike } from '@genoffice/pptx-render'

/** One glyph as returned by opentype.js (only the advance is read here). */
interface OpentypeGlyph {
  index?: number
  advanceWidth?: number
}

interface KernSubtable {
  posFormat?: number
}
interface KernLookup {
  subtables: KernSubtable[]
}

const kernLookupCache = new WeakMap<
  object,
  ((a: OpentypeGlyph, b: OpentypeGlyph) => number) | null
>()

/**
 * opentype.js's Font.getKerningValue trusts GPOS whenever the font has a GPOS table at
 * all: with the kern feature absent (Times New Roman) or wrapped in Extension lookups it
 * skips (Constantia, Cambria), the empty lookup list zeroes every pair and the `kern`
 * table it parsed is never consulted. PowerPoint kerns those fonts, so lines measured
 * unkerned ran ~1% long and broke a word early.
 */
function kernLookup(
  f: OpentypeRuntimeFont,
): ((a: OpentypeGlyph, b: OpentypeGlyph) => number) | null {
  const cached = kernLookupCache.get(f)
  if (cached !== undefined) return cached
  let fn: ((a: OpentypeGlyph, b: OpentypeGlyph) => number) | null = null
  const pos = f.position
  const script = pos?.getDefaultScriptName?.() ?? 'latn'
  let lookups: KernLookup[] = []
  try {
    lookups = pos?.getKerningTables?.(script) ?? []
    if (!lookups.length && pos?.getLookupTables) {
      lookups = pos
        .getLookupTables(script, undefined, 'kern', 9)
        .map((l) => ({
          subtables: l.subtables.flatMap((s) =>
            s.lookupType === 2 && s.extension ? [s.extension] : [],
          ),
        }))
        .filter((l) => l.subtables.length)
    }
  } catch {
    lookups = []
  }
  if (lookups.length && pos?.getKerningValue) {
    const get = pos.getKerningValue.bind(pos)
    fn = (a, b) => (a.index != null && b.index != null ? get(lookups, a.index, b.index) || 0 : 0)
  } else if (f.kerningPairs && Object.keys(f.kerningPairs).length) {
    const pairs = f.kerningPairs
    fn = (a, b) => pairs[`${a.index},${b.index}`] ?? 0
  }
  kernLookupCache.set(f, fn)
  return fn
}

/**
 * Structural view of the opentype.js runtime internals probed below (glyph lookup,
 * kern pairs, variable-font fvar/HVAR tables). Everything is feature-detected at
 * runtime; the cast just names the shape instead of erasing it with `any`.
 */
export interface OpentypeRuntimeFont extends OpentypeFontLike {
  charToGlyph?(char: string): OpentypeGlyph
  forEachGlyph?(
    text: string,
    x: number,
    y: number,
    fontSize: number,
    options: { kerning: boolean },
    visit: (glyph: OpentypeGlyph) => void,
  ): number
  getKerningValue?(left: unknown, right: unknown): number
  kerningPairs?: Record<string, number>
  position?: {
    getDefaultScriptName?(): string
    getKerningTables?(script: string): KernLookup[] | undefined
    getLookupTables?(
      script: string,
      language: string | undefined,
      feature: string,
      lookupType: number,
    ): Array<{ subtables: Array<{ lookupType?: number; extension?: KernSubtable }> }>
    getKerningValue?(lookups: KernLookup[], left: number, right: number): number
  }
  tables?: {
    fvar?: {
      axes?: Array<{ tag: string; minValue: number; maxValue: number; defaultValue: number }>
    }
    hvar?: unknown
  }
  variation?: {
    getTransform?(
      glyph: OpentypeGlyph,
      coords: Record<string, number>,
    ): { advanceWidth?: number } | undefined
  }
}

/**
 * Bypass opentype.js's getAdvanceWidth: it runs Bidi/GSUB text shaping and throws on
 * unsupported lookups (e.g. Inter's ccmp lookupType6/substFormat2); the caller catches and the
 * whole run falls back to heuristics — uppercase Latin gets underestimated ~18%, inter-word
 * spaces get swallowed, and runs can even overlap. The default desktop path accumulates
 * advances per code point. Embedded Web fonts keep their existing OpenType substitutions.
 */
export function wrapSafeAdvance(
  font: OpentypeFontLike,
  glyphs: 'individual' | 'shaped' = 'individual',
): OpentypeFontLike {
  const f = font as OpentypeRuntimeFont
  if (typeof f.charToGlyph !== 'function') return font
  return {
    unitsPerEm: font.unitsPerEm,
    ascender: font.ascender,
    descender: font.descender,
    ...(font.lineGap === undefined ? {} : { lineGap: font.lineGap }),
    ...(font.charToGlyphIndex
      ? { charToGlyphIndex: (ch: string) => font.charToGlyphIndex!(ch) }
      : {}),
    getAdvanceWidth(text: string, fontSize: number, options?: { kerning?: boolean }): number {
      const kern = options?.kerning !== false ? kernLookup(f) : null
      let units = 0
      let prev: OpentypeGlyph | null = null
      function addKerning(glyph: OpentypeGlyph) {
        if (kern && prev && glyph) {
          try {
            units += kern(prev, glyph)
          } catch {
            /* Treat a failed kern lookup as 0 */
          }
        }
        prev = glyph
      }
      // Embedded faces in the Web worker already use OpenType shaping. Keep its
      // glyph substitutions and apply the desktop kerning lookup to those glyphs.
      if (glyphs === 'shaped' && f.forEachGlyph) {
        if (!kern) return font.getAdvanceWidth(text, fontSize, options)
        const width = f.forEachGlyph(text, 0, 0, fontSize, { kerning: false }, addKerning)
        return width + (units / font.unitsPerEm) * fontSize
      }
      for (const ch of text) {
        const glyph = f.charToGlyph!(ch)
        units += glyph?.advanceWidth ?? 0
        addKerning(glyph)
      }
      return (units / font.unitsPerEm) * fontSize
    },
  }
}

export function prepareFaceMetrics(
  parsed: OpentypeFontLike,
  family: string,
  instance = parsed,
): OpentypeFontLike {
  // Non-variable fonts (instantiateWeight returned as-is) need the safe-advance wrapper;
  // the variable-font path already accumulates per glyph and is inherently safe
  let font = instance === parsed ? wrapSafeAdvance(parsed) : instance
  // hhea lineGap (external leading): lives only in the table, and the wrappers above
  // rebuild the object — carry it so single spacing includes it (CoreText semantics)
  const hheaGap = (parsed as { tables?: { hhea?: { lineGap?: number } } }).tables?.hhea?.lineGap
  if (typeof hheaGap === 'number' && hheaGap > 0) font = { ...font, lineGap: hheaGap }
  // Bundled Carlito ships Linux-style hhea metrics (1.0 em) while PowerPoint spaces
  // Calibri by the OS/2 win metrics (1.22 em) — take line metrics from OS/2 win so
  // substituted decks keep PowerPoint's line pitch.
  if (family.toLowerCase().startsWith('carlito')) {
    const os2 = (parsed as { tables?: { os2?: { usWinAscent?: number; usWinDescent?: number } } })
      .tables?.os2
    if (os2?.usWinAscent && os2.usWinDescent != null) {
      // Win metrics span the full 1.22em pitch (== hhea asc+desc+gap for Carlito):
      // the external leading is already inside them, adding it again double-counts
      font = {
        ...font,
        ascender: os2.usWinAscent,
        descender: -Math.abs(os2.usWinDescent),
        lineGap: 0,
      }
    }
  }
  return font
}
