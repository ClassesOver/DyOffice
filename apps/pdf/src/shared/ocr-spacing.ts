import { isNoSpaceScript, scriptOf } from '../../../../packages/pdf2docx/src/script'

/** No-space scripts (cjk/kana/thai, NOT hangul — Korean spaces are real) via
    the shared pdf2docx classifier, so the viewer and the converter agree. */
const noSpaceEdge = (code: number | undefined): boolean =>
  code !== undefined && isNoSpaceScript(scriptOf(code))
export const endsNoSpaceScript = (text: string): boolean => noSpaceEdge([...text].pop()?.codePointAt(0))
const startsNoSpaceScript = (text: string): boolean => noSpaceEdge(text.codePointAt(0))

/** A separator between two no-space-script neighbors is engine word
    segmentation, not a real space (Windows OcrLine.Text space-joins its CJK
    words) — writing it into the index would break search the same way
    unconditional joining did. */
export const spaceBetweenOcrWords = (previous: string, next: string): boolean =>
  !(endsNoSpaceScript(previous) && startsNoSpaceScript(next))
