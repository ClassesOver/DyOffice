import type { WorkbookExportPdfRequest } from '../shared/desktop-api'

/// OOXML paper-size code → Electron pageSize (custom sizes in inches).
/// ECMA-376 §18.3.1.70: unmapped codes previously fell back to A4 and
/// mis-scaled B4/B5/Folio/Statement output.
const PAPER_SIZES: Record<number, WorkbookExportPdfRequest['pageSize']> = {
  1: 'Letter',
  2: 'Letter',
  3: 'Tabloid',
  4: { width: 17, height: 11 },
  5: 'Legal',
  6: { width: 5.5, height: 8.5 },
  7: { width: 7.25, height: 10.5 },
  8: 'A3',
  9: 'A4',
  10: 'A4',
  11: 'A5',
  12: { width: 9.84, height: 13.9 },
  13: { width: 7.17, height: 10.12 },
  14: { width: 8.5, height: 13 },
  15: { width: 8.46, height: 10.83 },
  16: { width: 10, height: 14 },
  18: 'Letter',
}

const NAMED_PAPER_INCHES: Record<string, readonly [number, number]> = {
  Letter: [8.5, 11],
  Tabloid: [11, 17],
  Legal: [8.5, 14],
  A3: [11.69, 16.54],
  A4: [8.27, 11.69],
  A5: [5.83, 8.27],
}

export interface PaperGeometry {
  readonly pageSize: WorkbookExportPdfRequest['pageSize']
  readonly landscape: boolean
  /// Oriented paper size.
  readonly widthIn: number
  readonly heightIn: number
}

export function paperGeometry(
  paperSize: number,
  orientation: 'portrait' | 'landscape',
): PaperGeometry {
  const pageSize = PAPER_SIZES[paperSize] ?? 'A4'
  const [portraitWidth, portraitHeight] =
    typeof pageSize === 'string'
      ? (NAMED_PAPER_INCHES[pageSize] ?? NAMED_PAPER_INCHES.A4 ?? [8.27, 11.69])
      : [pageSize.width, pageSize.height]
  const landscape = orientation === 'landscape'
  return {
    pageSize,
    landscape,
    widthIn: landscape ? portraitHeight : portraitWidth,
    heightIn: landscape ? portraitWidth : portraitHeight,
  }
}
