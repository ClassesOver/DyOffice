/// Sheet geometry shared by the grid's page breaks, print preview and PDF.
import { columnIndex } from '@genoffice/xlsx-gateway/domain/cell-address'
import { parsePrintTitleSpan } from '@genoffice/xlsx-gateway/gateway/xlsx-page-setup'
import { paperGeometry } from './paper-geometry'
import type { EffectivePageSetup } from './print-settings'
import { t } from './i18n/locale'
import {
  HEADING_COLUMN_WIDTH_PT,
  HEADING_ROW_HEIGHT_PT,
  bodyColumns,
  bodyRows,
  type IndexSpan,
  type PaginationInput,
  type PrintArea,
} from './print-paginate'
import {
  fitToPageScale,
  MAX_PRINT_SCALE,
  MIN_PRINT_SCALE,
  type PrintAreaHeights,
} from './print-scale'

export class PrintError extends Error {}

/**
 * Univer dimension boundary: a corrupt workbook can report NaN/negative
 * widths/heights, which previously flowed into colgroup styles, left/top
 * accumulators, and scale math as NaNpt. Clamp to a finite positive value.
 */
export function finitePt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.min(value, 100000)
}

export function printDimensions(worksheet: {
  getRowHeight(row: number): number
  getColumnWidth(column: number): number
  getSheet?(): { getRowVisible(row: number): boolean; getColVisible(column: number): boolean }
}) {
  const sheet = worksheet.getSheet?.()
  const rowHeightPt = (row: number): number =>
    sheet && !sheet.getRowVisible(row) ? 0 : finitePt(worksheet.getRowHeight(row), 20) * 0.75
  const columnWidthPt = (column: number): number =>
    sheet && !sheet.getColVisible(column)
      ? 0
      : finitePt(worksheet.getColumnWidth(column), 64) * 0.75
  return { rowHeightPt, columnWidthPt }
}

export function printablePagePt(setup: EffectivePageSetup) {
  const paper = paperGeometry(setup.paperSize, setup.orientation)
  const margins = setup.margins
  const printableWidthPt = Math.max((paper.widthIn - margins.left - margins.right) * 72, 1)
  const printableHeightPt = Math.max((paper.heightIn - margins.top - margins.bottom) * 72, 1)
  return { width: printableWidthPt, height: printableHeightPt }
}

/// Full rows/columns follow the used extent. A rectangular print area can
/// be far from the data, so it must not require scanning the rest of the sheet.
export function resolvePrintAreas(references: readonly string[], getUsedArea: () => PrintArea): PrintArea[] {
  const spans = references.map(parsePrintTitleSpan)
  const usedArea = references.length === 0 || spans.some(Boolean) ? getUsedArea() : null
  const areas = references.map((reference, index) => {
    const span = spans[index]
    if (!span || !usedArea) return parseArea(reference)
    // Keep an explicitly requested empty band outside the used cells on its own page.
    if (span.axis === 'row') return {
      ...usedArea, startRow: span.start, endRow: Math.max(span.start, Math.min(span.end, usedArea.endRow)),
    }
    return {
      ...usedArea, startColumn: span.start, endColumn: Math.max(span.start, Math.min(span.end, usedArea.endColumn)),
    }
  })
  if (areas.length === 0 && usedArea) areas.push(usedArea)
  return areas
}

export function sheetPagination(
  setup: EffectivePageSetup,
  areas: readonly PrintArea[],
  { rowHeightPt, columnWidthPt }: ReturnType<typeof printDimensions>,
  manual?: Pick<PaginationInput, 'rowBreaks' | 'colBreaks'> | null,
) {
  const { width: printableWidthPt, height: printableHeightPt } = printablePagePt(setup)
  const titleRows = setup.printTitles ? parseTitleSpan(setup.printTitles, 'row') : null
  const titleColumns = setup.printTitleColumns ? parseTitleSpan(setup.printTitleColumns, 'column') : null
  const headings = setup.printHeadings

  const headingWidthPt = headings ? HEADING_COLUMN_WIDTH_PT : 0
  const headingHeightPt = headings ? HEADING_ROW_HEIGHT_PT : 0
  const titleRowsHeightPt = spanTotal(titleRows, rowHeightPt)

  const baseInput = {
    areas,
    rowHeightPt,
    columnWidthPt,
    titleRows,
    titleColumns,
    headingWidthPt,
    headingHeightPt,
  }
  const scale = setup.fitToPage
    ? fittedScale()
    : Math.min(MAX_PRINT_SCALE, Math.max(MIN_PRINT_SCALE, setup.scale / 100))

  // Excel ignores manual breaks while fit-to-page decides the scale.
  const breaks = setup.fitToPage ? null : manual
  const plan: PaginationInput = {
    ...baseInput,
    order: setup.pageOrder,
    rowBreaks: breaks?.rowBreaks ?? [],
    colBreaks: breaks?.colBreaks ?? [],
    pageWidthPt: printableWidthPt / scale,
    pageHeightPt: printableHeightPt / scale,
  }
  return { plan, scale, titleRowsHeightPt }

  function fittedScale(): number {
    const titleColumnsWidthPt = spanTotal(titleColumns, columnWidthPt)
    const areaHeights: PrintAreaHeights[] = []
    let contentWidthPt = 0
    for (const area of areas) {
      const rows = bodyRows(area, baseInput)
      const columns = bodyColumns(area, baseInput)
      areaHeights.push({
        repeatedHeightPt: headingHeightPt + titleRowsHeightPt,
        rowHeightsPt: rows.map(rowHeightPt),
      })
      contentWidthPt = Math.max(
        contentWidthPt,
        headingWidthPt + titleColumnsWidthPt + columns.reduce((sum, c) => sum + columnWidthPt(c), 0),
      )
    }
    return fitToPageScale({
      printableWidthPt,
      printableHeightPt,
      fitToWidth: setup.fitToWidth,
      fitToHeight: setup.fitToHeight,
      contentWidthPt,
      areas: areaHeights,
    })
  }
}

function parseArea(area: string): PrintArea {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7}):\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(area)
  if (!match) throw new PrintError(t('appPrintBadArea', { area }))
  const rows = [Number(match[2]) - 1, Number(match[4]) - 1]
  const columns = [columnIndex(match[1] ?? 'A'), columnIndex(match[3] ?? 'A')]
  return {
    startRow: Math.min(...rows),
    endRow: Math.max(...rows),
    startColumn: Math.min(...columns),
    endColumn: Math.max(...columns),
  }
}

function parseTitleSpan(titles: string, axis: 'row' | 'column'): IndexSpan {
  const span = parsePrintTitleSpan(titles)
  if (!span || span.axis !== axis) throw new PrintError(t('appPrintBadTitles', { titles }))
  if (span.end - span.start > 20) throw new PrintError(t('appPrintTitlesLimit'))
  return span
}

export function spanIndices(span: IndexSpan): number[] {
  return Array.from({ length: span.end - span.start + 1 }, (_, offset) => span.start + offset)
}

export function spanTotal(span: IndexSpan | null, sizeOf: (index: number) => number): number {
  return span ? spanIndices(span).reduce((sum, index) => sum + sizeOf(index), 0) : 0
}
