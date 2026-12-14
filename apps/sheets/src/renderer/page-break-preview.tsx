/**
 * Page Break Preview overlay (View tab): page boundaries drawn as float DOM
 * layers anchored to cell ranges, so they scroll and zoom with the grid.
 * Manual breaks are solid blue, automatic ones dashed; each page carries a
 * centered watermark label. Boundaries are computed from the session's page
 * setup (paper, margins, orientation, scale) against current row heights and
 * column widths — the same pt math the PDF export uses.
 */
import { resolveDuplicateSource } from './edit-journal'
import { pagesForArea, planPrintBands, type PrintArea } from './print-paginate'
import { printDimensions, resolvePrintAreas, sheetPagination } from './print-layout'
import type { EffectivePageSetup } from './print-settings'
import { t } from './i18n/locale'
import type { LazyWorkbookState, UniverRuntime, UniverWorksheet } from './univer-state'
import { fileToScreen } from './view-transform'

interface Disposable {
  dispose(): void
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

/// Bound total work across all areas, counting from the start of each
/// area so a small range far down the worksheet can still be shown.
function previewAreas(areas: readonly PrintArea[]): PrintArea[] {
  const result: PrintArea[] = []
  let rows = MAX_EXTENT_ROWS
  let columns = MAX_EXTENT_COLUMNS
  for (const area of areas) {
    if (!rows || !columns || result.length === MAX_BOUNDARY_LINES) break
    const endRow = Math.min(area.endRow, area.startRow + rows - 1)
    const endColumn = Math.min(area.endColumn, area.startColumn + columns - 1)
    result.push({ ...area, endRow, endColumn })
    rows -= endRow - area.startRow + 1
    columns -= endColumn - area.startColumn + 1
  }
  return result
}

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
  const areas = previewAreas(resolvePrintAreas(pageSetup.printAreas, () => ({
    startRow: 0,
    startColumn: 0,
    endRow: Math.max(worksheet.getLastRow(), extent.rows - 1, 0),
    endColumn: Math.max(worksheet.getLastColumn(), extent.columns - 1, 0),
  })))
  const { plan } = sheetPagination(pageSetup, areas, printDimensions(worksheet), breaks)
  const manualRows = new Set(plan.rowBreaks)
  const manualColumns = new Set(plan.colBreaks)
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

  let rowLines = 0
  let colLines = 0
  let labels = 0
  for (const bands of planPrintBands(plan)) {
    const area = areas[bands.area]!
    const { startRow, startColumn } = area
    const rows = area.endRow - startRow + 1
    const columns = area.endColumn - startColumn + 1
    layer(`${idPrefix}-outline-${bands.area}`, startRow, startColumn, rows, columns, () => (
      <div className="page-break-line page-break-outline" />
    ))
    for (let i = 1; i < bands.rowBands.length && rowLines < MAX_BOUNDARY_LINES; i++) {
      const row = bands.rowBands[i]!.start
      layer(`${idPrefix}-row-${rowLines++}`, row, startColumn, 1, columns, () => (
        <div className={`page-break-line page-break-row${manualRows.has(row) ? ' manual' : ''}`} />
      ))
    }
    for (let i = 1; i < bands.columnBands.length && colLines < MAX_BOUNDARY_LINES; i++) {
      const column = bands.columnBands[i]!.start
      layer(`${idPrefix}-col-${colLines++}`, startRow, column, rows, 1, () => (
        <div className={`page-break-line page-break-col${manualColumns.has(column) ? ' manual' : ''}`} />
      ))
    }
    for (const page of pagesForArea(bands, plan.order)) {
      if (labels === MAX_PAGE_LABELS) break
      const label = t('appPageWatermark', { page: (pageSetup.firstPageNumber ?? 1) + labels })
      layer(
        `${idPrefix}-page-${++labels}`,
        page.rowStart,
        page.colStart,
        page.rowEnd - page.rowStart + 1,
        page.colEnd - page.colStart + 1,
        () => <div className="page-break-watermark">{label}</div>,
      )
    }
  }
  return disposables
}
