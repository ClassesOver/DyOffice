import type { EmbeddedFontStyle } from '@genoffice/pptx-engine'

export function embeddedFontStyle(bold: boolean, italic: boolean): EmbeddedFontStyle {
  if (bold) return italic ? 'boldItalic' : 'bold'
  return italic ? 'italic' : 'regular'
}

const preferred: Record<EmbeddedFontStyle, readonly EmbeddedFontStyle[]> = {
  regular: ['regular'],
  bold: ['bold', 'regular'],
  italic: ['italic', 'regular'],
  boldItalic: ['boldItalic', 'bold', 'italic', 'regular'],
}

/** After the requested styles and regular, PowerPoint tries the other faces in declaration order. */
export function* matchingEmbeddedFaces<T>(styles: ReadonlyMap<EmbeddedFontStyle, T>, style: EmbeddedFontStyle) {
  for (const key of new Set([...preferred[style], ...styles.keys()])) {
    const face = styles.get(key)
    if (face !== undefined) yield face
  }
}
