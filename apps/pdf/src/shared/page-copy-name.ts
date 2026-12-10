import { fitExportStem } from '../../../../packages/ui/src/export-image-names'

export function pdfCopyName(stem: string, suffix: string): string {
  return fitExportStem(stem, suffix) + suffix
}

/** The first and last visible page numbers are one-based, as in the PDF ribbon. */
export function extractedPdfName(stem: string, first: number, last: number): string {
  const suffix = first === last ? `-p${first}.pdf` : `-p${first}-${last}.pdf`
  return pdfCopyName(stem, suffix)
}

export function layoutPdfName(stem: string, operation: {kind: 'split'} | {kind: 'merge'; perSheet: number}): string {
  const suffix = operation.kind === 'split' ? '-split.pdf' : `-${operation.perSheet}in1.pdf`
  return pdfCopyName(stem, suffix)
}
