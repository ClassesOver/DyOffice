import { readFileSync } from 'node:fs'

export type EditFontStyle = 'regular' | 'bold' | 'italic' | 'bolditalic'

/** Font files for the user-selectable rebuild fonts by style, first readable wins
    (single-face sfnt only) */
const EDIT_FONT_PATHS: Record<string, Record<EditFontStyle, string[]>> = {
  arial: {
    regular: [
      '/System/Library/Fonts/Supplemental/Arial.ttf',
      'C:\\Windows\\Fonts\\arial.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    ],
    bold: [
      '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
      'C:\\Windows\\Fonts\\arialbd.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    ],
    italic: [
      '/System/Library/Fonts/Supplemental/Arial Italic.ttf',
      'C:\\Windows\\Fonts\\ariali.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf',
    ],
    bolditalic: [
      '/System/Library/Fonts/Supplemental/Arial Bold Italic.ttf',
      'C:\\Windows\\Fonts\\arialbi.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf',
    ],
  },
  times: {
    regular: [
      '/System/Library/Fonts/Supplemental/Times New Roman.ttf',
      'C:\\Windows\\Fonts\\times.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf',
    ],
    bold: [
      '/System/Library/Fonts/Supplemental/Times New Roman Bold.ttf',
      'C:\\Windows\\Fonts\\timesbd.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf',
    ],
    italic: [
      '/System/Library/Fonts/Supplemental/Times New Roman Italic.ttf',
      'C:\\Windows\\Fonts\\timesi.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Italic.ttf',
    ],
    bolditalic: [
      '/System/Library/Fonts/Supplemental/Times New Roman Bold Italic.ttf',
      'C:\\Windows\\Fonts\\timesbi.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSerif-BoldItalic.ttf',
    ],
  },
  courier: {
    regular: [
      '/System/Library/Fonts/Supplemental/Courier New.ttf',
      'C:\\Windows\\Fonts\\cour.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
    ],
    bold: [
      '/System/Library/Fonts/Supplemental/Courier New Bold.ttf',
      'C:\\Windows\\Fonts\\courbd.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf',
    ],
    italic: [
      '/System/Library/Fonts/Supplemental/Courier New Italic.ttf',
      'C:\\Windows\\Fonts\\couri.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationMono-Italic.ttf',
    ],
    bolditalic: [
      '/System/Library/Fonts/Supplemental/Courier New Bold Italic.ttf',
      'C:\\Windows\\Fonts\\courbi.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationMono-BoldItalic.ttf',
    ],
  },
}

const editFontCache = new Map<string, Buffer | null>()

export function loadEditFont(id: string, style: EditFontStyle = 'regular'): Buffer | null {
  const key = `${id}#${style}`
  let cached = editFontCache.get(key)
  if (cached === undefined) {
    cached = null
    for (const p of EDIT_FONT_PATHS[id]?.[style] ?? []) {
      try {
        cached = readFileSync(p)
        break
      } catch {
        /* try next */
      }
    }
    editFontCache.set(key, cached)
  }
  return cached
}

/** Edit-font ids that resolve to a readable font file on this machine */
export function listEditFonts(): string[] {
  return Object.keys(EDIT_FONT_PATHS).filter((id) => loadEditFont(id) !== null)
}
