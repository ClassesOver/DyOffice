/**
 * Page Break Preview overlay (View tab): page boundaries drawn as float DOM
 * layers anchored to cell ranges, so they scroll and zoom with the grid.
 * Manual breaks are solid blue, automatic ones dashed; each page carries a
 * centered watermark label. Boundaries are computed from the session's page
 * setup (paper, margins, orientation, scale) against current row heights and
 * column widths — the same pt math the PDF export uses.
 */
import { resolveDuplicateSource } from './edit-journal'
import { HEADING_COLUMN_WIDTH_PT, HEADING_ROW_HEIGHT_PT } from './print-paginate'
import { fitToPageScale, MAX_PRINT_SCALE, MIN_PRINT_SCALE } from './print-scale'
import { paperGeometry } from './paper-geometry'
import type { EffectivePageSetup } from './print-settings'
import { t } from './i18n/locale'
import type { LazyWorkbookState, UniverRuntime, UniverWorksheet } from './univer-state'
import { fileToScreen } from './view-transform'

interface Disposable {
  dispose(): void
}

/// A page boundary: the break sits before this row/column index.
export interface PageBoundary {
  readonly index: number
  readonly manual: boolean
}

export function printablePagePt(pageSetup: EffectivePageSetup): {
  width: number
  height: number
} {
  const paper = paperGeometry(pageSetup.paperSize, pageSetup.orientation)
  const { margins } = pageSetup
  const width = paper.widthIn - margins.left - margins.right
  const height = paper.heightIn - margins.top - margins.bottom
  return { width: Math.max(width * 72, 1), height: Math.max(height * 72, 1) }
}

/// Walks one axis accumulating scaled pt sizes; a boundary lands where the
/// next row/column would overflow the printable size, or at a manual break.
export function computePageBoundaries(
  sizeOf: (index: number) => number,
  count: number,
  printableSizePt: number,
  scale: number,
  manual: readonly number[],
): PageBoundary[] {
  const manualSet = new Set(manual.filter((index) => index > 0 && index < count))
  const boundaries: PageBoundary[] = []
  let used = 0
  for (let index = 0; index < count; index += 1) {
    if (manualSet.has(index)) {
      boundaries.push({ index, manual: true })
      used = 0
    }
    const size = sizeOf(index) * 0.75 * scale
    if (used > 0 && used + size > printableSizePt) {
      if (!manualSet.has(index)) boundaries.push({ index, manual: false })
      used = 0
    }
    used += size
  }
  return boundaries
}

/// The sheet's manual break set in screen coordinates: the journal's
/// replacement set when present, else the file's breaks shifted through this
/// session's structural ops. null until the sheet finishes indexing (the
/// file set is unknown before that).
export function effectivePageBreaks(
  state: LazyWorkbookState,
  sheetId: string,
): { rowBreaks: number[]; colBreaks: number[] } | null {
  const journal = state.editJournal.pageSetup.get(sheetId)
  const sourceId = resolveDuplicateSource(state.editJournal, sheetId)
  const file = state.sheetPageBreaks.get(sheetId) ?? (sourceId ? state.sheetPageBreaks.get(sourceId) : undefined)
  if (sourceId && !file && (journal?.rowBreaks === undefined || journal.colBreaks === undefined)) {
    return null
  }
  const ops = state.editJournal.structuralOps.get(sheetId) ?? []
  const mapped = (axis: 'row' | 'column', ids: readonly number[]): number[] =>
    ids.map((id) => fileToScreen(ops, axis, id)).filter((id): id is number => id !== null && id > 0)
  return {
    rowBreaks: journal?.rowBreaks ?? mapped('row', file?.rowBreaks ?? []),
    colBreaks: journal?.colBreaks ?? mapped('column', file?.colBreaks ?? []),
  }
}

const MAX_PAGE_LABELS = 60
/// Float-DOM layers are not free: cap the walked extent and the number of
/// boundary lines so a million-row sheet cannot freeze the grid — the
/// preview truncates instead (Excel grays that region out too).
const MAX_EXTENT_ROWS = 20_000
const MAX_EXTENT_COLUMNS = 2_000
const MAX_BOUNDARY_LINES = 200

export function installPageBreakPreview(
  runtime: UniverRuntime,
  worksheet: UniverWorksheet,
  pageSetup: EffectivePageSetup,
  breaks: { rowBreaks: readonly number[]; colBreaks: readonly number[] },
  /// File-declared sheet extent in screen space: under lazy streaming
  /// getLastRow/getLastColumn only see the rows already loaded into Univer.
  extent: { rows: number; columns: number },
  idPrefix: string,
): Disposable[] {
  const rows = Math.min(Math.max(worksheet.getLastRow() + 1, extent.rows, 1), MAX_EXTENT_ROWS)
  const columns = Math.min(
    Math.max(worksheet.getLastColumn() + 1, extent.columns, 1),
    MAX_EXTENT_COLUMNS,
  )
  const page = printablePagePt(pageSetup)
  const sheet = worksheet.getSheet?.()
  const rowPixels = Array.from({ length: rows }, (_, row) =>
    sheet && !sheet.getRowVisible(row) ? 0 : worksheet.getRowHeight(row),
  )
  const columnPixels = Array.from({ length: columns }, (_, column) =>
    sheet && !sheet.getColVisible(column) ? 0 : worksheet.getColumnWidth(column),
  )
  const headingHeight = pageSetup.printHeadings ? HEADING_ROW_HEIGHT_PT : 0
  const headingWidth = pageSetup.printHeadings ? HEADING_COLUMN_WIDTH_PT : 0
  const scale = pageSetup.fitToPage
    ? fitToPageScale({
        printableWidthPt: page.width,
        printableHeightPt: page.height,
        fitToWidth: pageSetup.fitToWidth,
        fitToHeight: pageSetup.fitToHeight,
        contentWidthPt: headingWidth + columnPixels.reduce((sum, px) => sum + px * 0.75, 0),
        areas: [{ repeatedHeightPt: headingHeight, rowHeightsPt: rowPixels.map(px => px * 0.75) }],
      })
    : Math.min(MAX_PRINT_SCALE, Math.max(MIN_PRINT_SCALE, pageSetup.scale / 100))
  const rowBoundaries = computePageBoundaries(
    (index) => rowPixels[index]!,
    rows,
    page.height / scale - headingHeight,
    1,
    pageSetup.fitToPage ? [] : breaks.rowBreaks,
  ).slice(0, MAX_BOUNDARY_LINES)
  const colBoundaries = computePageBoundaries(
    (index) => columnPixels[index]!,
    columns,
    page.width / scale - headingWidth,
    1,
    pageSetup.fitToPage ? [] : breaks.colBreaks,
  ).slice(0, MAX_BOUNDARY_LINES)

  const disposables: Disposable[] = []
  const layer = (
    key: string,
    startRow: number,
    startColumn: number,
    rowCount: number,
    columnCount: number,
    render: () => React.JSX.Element,
  ): void => {
    disposables.push(runtime.univerAPI.registerComponent(key, render))
    const floating = worksheet.addFloatDomToRange(
      worksheet.getRange(startRow, startColumn, rowCount, columnCount),
      { componentKey: key, allowTransform: false, eventPassThrough: true },
      {},
      key,
    )
    if (floating) disposables.push(floating)
  }

  layer(`${idPrefix}-outline`, 0, 0, rows, columns, () => (
    <div className="page-break-line page-break-outline" />
  ))
  rowBoundaries.forEach((boundary, index) => {
    layer(`${idPrefix}-row-${index}`, boundary.index, 0, 1, columns, () => (
      <div className={`page-break-line page-break-row${boundary.manual ? ' manual' : ''}`} />
    ))
  })
  colBoundaries.forEach((boundary, index) => {
    layer(`${idPrefix}-col-${index}`, 0, boundary.index, rows, 1, () => (
      <div className={`page-break-line page-break-col${boundary.manual ? ' manual' : ''}`} />
    ))
  })

  const rowEdges = [0, ...rowBoundaries.map((boundary) => boundary.index), rows]
  const colEdges = [0, ...colBoundaries.map((boundary) => boundary.index), columns]
  const acrossFirst = pageSetup.pageOrder === 'overThenDown'
  const pageRows = rowEdges.length - 1
  const pageColumns = colEdges.length - 1
  const count = Math.min(pageRows * pageColumns, MAX_PAGE_LABELS)
  for (let index = 0; index < count; index += 1) {
    const rowPage = acrossFirst ? Math.floor(index / pageColumns) : index % pageRows
    const colPage = acrossFirst ? index % pageColumns : Math.floor(index / pageRows)
    const startRow = rowEdges[rowPage]!
    const startColumn = colEdges[colPage]!
    const label = t('appPageWatermark', { page: (pageSetup.firstPageNumber ?? 1) + index })
    layer(
      `${idPrefix}-page-${index + 1}`,
      startRow,
      startColumn,
      rowEdges[rowPage + 1]! - startRow,
      colEdges[colPage + 1]! - startColumn,
      () => <div className="page-break-watermark">{label}</div>,
    )
  }
  return disposables
}
