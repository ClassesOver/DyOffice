/**
 * Page Layout commands, header/footer, freeze journaling and PDF export.
 * Extracted from App.tsx; the App component passes a PageLayoutContext built
 * fresh per call so refs and state never go stale. Page-setup edits journal
 * per-sheet print settings; nothing renders in the grid (Univer has no
 * page-layout view), everything lands in the saved file.
 */
import { isMetafileMime, metafileToDataUrl } from '@genoffice/docx-engine/metafile'
import { RANGE_TYPE } from '@univerjs/core'
import { MAX_GRID_ROWS } from '@genoffice/xlsx-gateway/shared/grid-bounds'
import { iconMap } from '@univerjs/preset-sheets-conditional-formatting'
import type { PrinterInfo, WorkbookExportPdfRequest } from '../shared/desktop-api'
import type { FWorksheet } from '@univerjs/sheets/facade'
import type { WorkbookOperation } from '@genoffice/xlsx-gateway/domain/workbook-dsl'
import type { ApplyOutcome } from '@genoffice/xlsx-gateway/domain/workbook.types'

import { columnLabel } from '@genoffice/xlsx-gateway/domain/cell-address'
import {
  hyperlinkEditAt,
  isSheetRemoved,
  journalSize,
  recordPageSetup,
  resolveDuplicateSource,
  recordThemeColors,
  recordThemeFonts,
  type HeaderFooterParts,
  type PageSetupJournalState,
} from './edit-journal'
import type { HeaderFooterResult } from './HeaderFooterDialog'
import { t } from './i18n/locale'
import { effectivePageBreaks } from './page-break-preview'
import { COLOR_SCHEMES, FONT_SCHEMES, rethemeStyles, THEME_PRESETS } from './themes'
import { settleFormulas } from './formula-settle'
import { startFullLoad } from './full-load'
import { fitsFullLoad, workbookCellCounts } from './load-budget'
import { ensureSheetFileState, loadVisibleRange, projectVisualEdits, readChartRangeVector } from './univer-sync'
import {
  layoutSheetPrint,
  PrintError,
  printRequest,
  type HeaderFooterPictureImage,
  type PrintWorksheet,
  type SheetPrintDocument,
} from './print-html'
import {
  clampTitleRows,
  decodeHeaderFooter,
  resolveEffectivePageSetup,
  type EffectivePageSetup,
  type HeaderFooterPictureSlot,
} from './print-settings'
import { settleVisualNodes, snapshotPrintVisuals, snapshotSheetVisuals } from './print-visuals'
import { sheetIsRightToLeft } from './sheet-rtl-view'
import { installedVisualFrames, type InstalledVisualFrame } from './WorkbookVisuals'
import type { ActiveWorkbook, LazyWorkbookState, UniverRuntime } from './univer-state'

const PAPER_NAMES: Record<string, string> = {
  1: 'Letter',
  3: 'Tabloid',
  5: 'Legal',
  7: 'Executive',
  8: 'A3',
  9: 'A4',
  11: 'A5',
}

/** The App refs/state the page-layout actions need; built fresh per call. */
export interface PageLayoutContext {
  univerRef: { readonly current: UniverRuntime | null }
  /// The App's live ref (not a snapshot): loadVisibleRange's staleness
  /// guards compare against `.current` after awaits.
  lazyWorkbookRef: { current: LazyWorkbookState | null }
  setMessage: (message: string) => void
  setPendingEdits: (count: number) => void
  /// Re-renders the Page Break Preview overlay when page geometry changed.
  refreshPageBreakPreview?: () => void
  /// Re-queues the floating visuals' install so a print right after load
  /// (headless export) finds their frames; optional for callers without visuals.
  requestVisualInstall?: () => void
  /// Page-setup edits run as set_page_setup ops through the shared executor.
  runOps: (
    ops: readonly WorkbookOperation[],
    successMessage?: string | null,
  ) => Promise<ApplyOutcome>
}

const PAGE_SETUP_OP_FIELDS = new Set([
  'orientation',
  'paperSize',
  'scale',
  'fitToWidth',
  'fitToHeight',
  'fitToPage',
  'margins',
  'printGridlines',
  'printHeadings',
  'printArea',
])

function selectedPrintAreas(worksheet: FWorksheet | null | undefined): string[] {
  return (worksheet?.getSelection()?.getActiveRangeList() ?? []).map((range) => {
    const { startRow, endRow, startColumn, endColumn, rangeType } = range.getRange()
    if (rangeType === RANGE_TYPE.ALL) return `1:${MAX_GRID_ROWS}`
    if (rangeType === RANGE_TYPE.ROW) return `${startRow + 1}:${endRow + 1}`
    if (rangeType === RANGE_TYPE.COLUMN) return `${columnLabel(startColumn)}:${columnLabel(endColumn)}`
    return `${columnLabel(startColumn)}${startRow + 1}:${columnLabel(endColumn)}${endRow + 1}`
  })
}

export function handlePageLayoutCommand(ctx: PageLayoutContext, rest: string): void {
  const runtime = ctx.univerRef.current
  const state = ctx.lazyWorkbookRef.current
  if (!runtime) return
  if (!state) {
    ctx.setMessage(t('appPageSetupNeedsFile'))
    return
  }
  const worksheet = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
  const sheetId = worksheet?.getSheetId()
  if (!sheetId || isSheetRemoved(state.editJournal, sheetId)) return
  const recordDirect = (patch: PageSetupJournalState, note: string): void => {
    recordPageSetup(state.editJournal, sheetId, patch)
    ctx.setPendingEdits(journalSize(state.editJournal))
    ctx.setMessage(t('appPageSetupRecorded', { note }))
    ctx.refreshPageBreakPreview?.()
  }
  // Fields set_page_setup carries (fitToPage is derived by the executor);
  // breaks and print titles have no op yet and journal directly.
  const record = (patch: PageSetupJournalState, note: string): void => {
    if (!Object.keys(patch).every((key) => PAGE_SETUP_OP_FIELDS.has(key))) {
      recordDirect(patch, note)
      return
    }
    const op: WorkbookOperation = {
      op: 'set_page_setup',
      sheetId,
      ...(patch.orientation !== undefined ? { orientation: patch.orientation } : {}),
      ...(patch.paperSize !== undefined ? { paperSize: patch.paperSize } : {}),
      ...(patch.scale !== undefined ? { scale: patch.scale } : {}),
      ...(patch.fitToWidth !== undefined ? { fitToWidth: patch.fitToWidth } : {}),
      ...(patch.fitToHeight !== undefined ? { fitToHeight: patch.fitToHeight } : {}),
      ...(patch.margins !== undefined ? { margins: patch.margins } : {}),
      ...(patch.printGridlines !== undefined ? { printGridlines: patch.printGridlines } : {}),
      ...(patch.printHeadings !== undefined ? { printHeadings: patch.printHeadings } : {}),
      ...(patch.printArea !== undefined ? { printArea: patch.printArea } : {}),
    }
    void ctx
      .runOps([op], t('appPageSetupRecorded', { note }))
      .then((outcome) => outcome.ok && ctx.refreshPageBreakPreview?.())
  }
  const separator = rest.indexOf(':')
  const key = separator === -1 ? rest : rest.slice(0, separator)
  const value = separator === -1 ? '' : rest.slice(separator + 1)
  switch (key) {
    case 'orientation':
      if (value !== 'portrait' && value !== 'landscape') return
      record(
        { orientation: value },
        value === 'portrait' ? t('appOrientationPortrait') : t('appOrientationLandscape'),
      )
      return
    case 'margins':
      if (value !== 'normal' && value !== 'wide' && value !== 'narrow') return
      record(
        { margins: value },
        t(
          value === 'normal'
            ? 'appMarginsNormal'
            : value === 'wide'
              ? 'appMarginsWide'
              : 'appMarginsNarrow',
        ),
      )
      return
    case 'paper': {
      const code = Number(value)
      if (!Number.isInteger(code) || code < 1 || code > 118) return
      record({ paperSize: code }, t('appPaperSizeNote', { name: PAPER_NAMES[value] ?? value }))
      return
    }
    case 'scale': {
      const scale = Number(value)
      if (!Number.isInteger(scale) || scale < 10 || scale > 400) return
      record({ scale, fitToPage: false }, t('appPrintScaleNote', { scale }))
      return
    }
    case 'fit-width':
    case 'fit-height': {
      const pages = Number(value)
      if (!Number.isInteger(pages) || pages < 0 || pages > 32_767) return
      const fitValue = pages === 0 ? t('appFitAutomatic') : t('appFitPages', { count: pages })
      record(
        key === 'fit-width' ? { fitToWidth: pages } : { fitToHeight: pages },
        key === 'fit-width'
          ? t('appFitWidthNote', { value: fitValue })
          : t('appFitHeightNote', { value: fitValue }),
      )
      return
    }
    case 'fit': {
      const [width, height] = value.split(',').map(Number)
      if (!Number.isInteger(width) || !Number.isInteger(height)) return
      if (width === undefined || height === undefined ||
          width < 0 || height < 0 || width > 32_767 || height > 32_767) return
      record(
        { fitToWidth: width, fitToHeight: height, fitToPage: width > 0 || height > 0 },
        t('appFitWidthNote', {
          value: width === 0 ? t('appFitAutomatic') : t('appFitPages', { count: width }),
        }),
      )
      return
    }
    case 'print-gridlines':
      record(
        { printGridlines: value === '1' },
        value === '1' ? t('appGridlinesWillPrint') : t('appGridlinesWontPrint'),
      )
      return
    case 'print-headings':
      record(
        { printHeadings: value === '1' },
        value === '1' ? t('appHeadingsWillPrint') : t('appHeadingsWontPrint'),
      )
      return
    case 'print-area': {
      if (value === 'clear') {
        record({ printArea: null }, t('appPrintAreaCleared'))
        return
      }
      const area = selectedPrintAreas(worksheet).join(',')
      if (!area) {
        ctx.setMessage(t('appSelectPrintRange'))
        return
      }
      record({ printArea: area }, t('appPrintAreaNote', { area }))
      return
    }
    case 'theme':
    case 'theme-colors':
    case 'theme-fonts': {
      if (!state.file.themeColors || (key === 'theme-fonts' && !state.file.themeFonts)) {
        ctx.setMessage(t('appThemeNeedsThemePart'))
        return
      }
      const colors =
        key === 'theme-fonts' ? undefined : COLOR_SCHEMES.find((entry) => entry.id === value)
      // A theme without a rewritable fontScheme keeps its fonts: journaling
      // one would poison every subsequent save.
      const fonts =
        key === 'theme-colors' || !state.file.themeFonts
          ? undefined
          : key === 'theme'
            ? THEME_PRESETS.find((entry) => entry.id === value)?.fonts
            : FONT_SCHEMES.find((entry) => entry.id === value)
      if (colors === undefined && fonts === undefined) return
      if (colors !== undefined) {
        recordThemeColors(state.editJournal, colors.name, colors.values)
        state.file.themeColors = [...colors.values]
      }
      if (fonts !== undefined) {
        recordThemeFonts(state.editJournal, fonts.name, fonts.major, fonts.minor)
        state.file.themeFonts = { major: fonts.major, minor: fonts.minor }
      }
      // Live re-resolution: styles carrying theme provenance recolor now;
      // charts/CF colors follow on the save's reopen (which reparses the
      // rewritten theme part).
      state.file.styles = rethemeStyles(
        state.file.styles,
        state.file.themeColors,
        state.file.themeFonts ?? null,
      )
      for (const loadedSheetId of [...state.loadedRanges.keys()]) {
        state.loadedRanges.delete(loadedSheetId)
        state.appliedRowKeys.delete(loadedSheetId)
      }
      ctx.setPendingEdits(journalSize(state.editJournal))
      const active = runtime.univerAPI.getActiveWorkbook()?.getActiveSheet()
      if (active) {
        // Silent repaint: this reload only re-applies the re-themed styles;
        // its async streaming progress would otherwise land after (and wipe)
        // the theme confirmation below.
        void loadVisibleRange(runtime, ctx.lazyWorkbookRef, active, () => undefined)
      }
      ctx.setMessage(t('appThemeApplied', { name: (colors ?? fonts)?.name ?? value }))
      return
    }
    case 'breaks': {
      if (value !== 'insert' && value !== 'remove' && value !== 'reset') return
      const current = effectivePageBreaks(state, sheetId)
      if (current === null) {
        ctx.setMessage(t('appBreaksNeedIndexed'))
        return
      }
      if (value === 'reset') {
        record({ rowBreaks: [], colBreaks: [] }, t('appBreaksReset'))
        return
      }
      const range = runtime.univerAPI.getActiveWorkbook()?.getActiveRange()
      if (!range || !worksheet) {
        ctx.setMessage(t('appBreaksNeedCell'))
        return
      }
      const row = range.getRow()
      const column = range.getColumn()
      // Excel: a full-row selection places only the horizontal break, a
      // full-column selection only the vertical one; a cell places both.
      const fullRow = range.getWidth() >= worksheet.getMaxColumns()
      const fullColumn = range.getHeight() >= worksheet.getMaxRows()
      const wantRow = !fullColumn && row > 0
      const wantColumn = !fullRow && column > 0
      if (value === 'insert') {
        if (!wantRow && !wantColumn) {
          ctx.setMessage(t('appBreaksNeedCell'))
          return
        }
        const rowBreaks = wantRow
          ? [...new Set([...current.rowBreaks, row])].sort((a, b) => a - b)
          : current.rowBreaks
        const colBreaks = wantColumn
          ? [...new Set([...current.colBreaks, column])].sort((a, b) => a - b)
          : current.colBreaks
        record({ rowBreaks, colBreaks }, t('appBreakInserted'))
        return
      }
      const rowBreaks = current.rowBreaks.filter((id) => !(wantRow && id === row))
      const colBreaks = current.colBreaks.filter((id) => !(wantColumn && id === column))
      if (
        rowBreaks.length === current.rowBreaks.length &&
        colBreaks.length === current.colBreaks.length
      ) {
        ctx.setMessage(t('appBreakNoneHere'))
        return
      }
      record({ rowBreaks, colBreaks }, t('appBreakRemoved'))
      return
    }
    case 'print-titles': {
      if (value === 'clear') {
        record({ printTitles: null }, t('appPrintTitlesCleared'))
        return
      }
      if (value === 'first-row') {
        record({ printTitles: '1:1' }, t('appRow1Repeats'))
        return
      }
      const range = runtime.univerAPI.getActiveWorkbook()?.getActiveRange()
      if (!range) {
        ctx.setMessage(t('appSelectRepeatRows'))
        return
      }
      const start = range.getRow() + 1
      // Cap at the layout's 21 title rows so a tall selection still repeats
      // its top rows instead of being dropped downstream as an over-cap span.
      const rows = clampTitleRows(start, range.getRow() + range.getHeight())
      record({ printTitles: rows }, t('appRowsRepeat', { rows }))
      return
    }
    default:
      return
  }
}

export interface HeaderFooterEditor extends HeaderFooterResult {
  apply(result: HeaderFooterResult): string | null
}

function sameHeaderFooter(a: HeaderFooterParts | null, b: HeaderFooterParts | null): boolean {
  return (
    (a?.left ?? '') === (b?.left ?? '') &&
    (a?.center ?? '') === (b?.center ?? '') &&
    (a?.right ?? '') === (b?.right ?? '')
  )
}

// A copy gets its own file part on save. Until then its unchanged print
// settings come from the worksheet part it was copied from.
export function printSettingsSheetId(state: LazyWorkbookState, sheetId: string): string {
  return state.sheetFilePageSetups.has(sheetId)
    ? sheetId
    : resolveDuplicateSource(state.editJournal, sheetId) ?? sheetId
}

export async function openHeaderFooterEditor(ctx: PageLayoutContext): Promise<HeaderFooterEditor | null> {
  const state = ctx.lazyWorkbookRef.current
  if (!state) {
    ctx.setMessage(t('appHfNeedsFile'))
    return null
  }
  const activeSheetId = () => ctx.univerRef.current?.univerAPI
    .getActiveWorkbook()
    ?.getActiveSheet()
    ?.getSheetId()
  const sheetId = activeSheetId()
  if (!sheetId || isSheetRemoved(state.editJournal, sheetId) ||
      !(await ensureSheetFileState(state, printSettingsSheetId(state, sheetId), ctx.lazyWorkbookRef))) {
    ctx.setMessage(t('appActiveSheetUnavailable'))
    return null
  }
  const isCurrent = (): boolean =>
    ctx.lazyWorkbookRef.current === state && activeSheetId() === sheetId &&
    !isSheetRemoved(state.editJournal, sheetId)
  if (!isCurrent()) return null

  const saved = state.sheetFilePageSetups.get(printSettingsSheetId(state, sheetId))
  const pending = state.editJournal.pageSetup.get(sheetId)
  const header = pending?.header === undefined
    ? decodeHeaderFooter(saved?.oddHeader ?? '', true)
    : pending.header
  const footer = pending?.footer === undefined
    ? decodeHeaderFooter(saved?.oddFooter ?? '', true)
    : pending.footer
  return {
    header,
    footer,
    apply(result) {
      if (!isCurrent()) return t('appActiveSheetUnavailable')
      const patch: PageSetupJournalState = {}
      if (!sameHeaderFooter(header, result.header)) patch.header = result.header
      if (!sameHeaderFooter(footer, result.footer)) patch.footer = result.footer
      if (Object.keys(patch).length === 0) return null
      recordPageSetup(state.editJournal, sheetId, patch)
      ctx.setPendingEdits(journalSize(state.editJournal))
      ctx.setMessage(t('appHfUpdated'))
      return null
    },
  }
}

/// One sheet laid out as print pages with its Page Layout settings, the
/// dialog's unsaved overrides on top; `selection` prints that range instead
/// of the print area.
async function sheetPrintDocument(
  ctx: PageLayoutContext,
  state: LazyWorkbookState | null,
  worksheet: FWorksheet,
  overrides: PageSetupJournalState,
  selectionAreas: readonly string[] | null,
  now: Date,
  useLiveVisuals: boolean,
): Promise<SheetPrintDocument> {
  const sheetId = worksheet.getSheetId()
  // A sheet the viewport never visited has no captured file state, so its
  // page setup (and manual breaks) would print with the defaults instead of
  // the file's. Index it on demand; when that does not finish in time, the
  // defaults print as before.
  if (state) await ensureSheetFileState(state, printSettingsSheetId(state, sheetId), ctx.lazyWorkbookRef)
  const journal = { ...(state?.editJournal.pageSetup.get(sheetId) ?? {}), ...overrides }
  const fileSetup = state ? state.sheetFilePageSetups.get(printSettingsSheetId(state, sheetId)) ?? null : null
  const fileSheet = state?.file.sheets.find((sheet) => sheet.id === sheetId)
  const setup = resolveEffectivePageSetup(
    journal,
    fileSetup,
    {
      ...(fileSheet?.printArea === undefined ? {} : { printArea: fileSheet.printArea }),
      ...(fileSheet?.printTitles === undefined ? {} : { printTitles: fileSheet.printTitles }),
    },
    state?.editJournal.structuralOps.get(sheetId) ?? [],
  )
  const baseName = (state?.file.name ?? 'Book1').replace(/\.[^.]+$/, '')
  const chartSheet = fileSheet?.chartSheet === true
  const printGraphics = chartSheet || !setup.draft
  const pictures = state && printGraphics
    ? await loadHeaderFooterPictures(state.file.sessionId, setup.headerFooterPictures)
    : new Map<string, HeaderFooterPictureImage>()
  const runtime = ctx.univerRef.current
  const visuals = !printGraphics
    ? undefined
    : (!useLiveVisuals || chartSheet) && state && runtime
      ? await snapshotSheetVisuals(
          document,
          worksheet,
          {
            sessionId: state.file.sessionId,
            visuals: [
              ...projectVisualEdits(state.file.visuals, state.editJournal.visualEdits),
              ...state.editJournal.visualAdds,
            ].filter((visual) => visual.sheetId === sheetId),
          },
          {
            edits: state.editJournal.chartEdits,
            onEdit: () => undefined,
            readVector: (chartPath, range) => readChartRangeVector(state, runtime, chartPath, range),
          },
        )
      : snapshotPrintVisuals(document, await settledVisualFrames(ctx, state, sheetId))
  const savedLinks = state?.hyperlinkTargets.get(sheetId)
  return layoutSheetPrint(
    worksheet as unknown as PrintWorksheet,
    setup,
    baseName,
    worksheet.getSheetName(),
    pictures,
    visuals,
    {
      chartSheet,
      conditionalIcons: iconMap,
      cellHyperlink: state && (savedLinks?.size || state.editJournal.hyperlinks.get(sheetId)?.size)
        ? (row, column) => {
            const pending = hyperlinkEditAt(state.editJournal, sheetId, row, column)
            return pending === undefined ? savedLinks?.get(`${row}:${column}`) : pending
          }
        : undefined,
      rightToLeft: journal.rightToLeft ?? fileSheet?.rightToLeft ?? sheetIsRightToLeft(worksheet),
      breaks: state ? effectivePageBreaks(state, sheetId) : null,
      selectionAreas,
      now,
      headerFooterTheme: { colors: state?.file.themeColors, fonts: state?.file.themeFonts },
    },
  )
}

export type PrintRange = 'active' | 'workbook' | 'selection'

export interface PrintJob {
  readonly documents: readonly SheetPrintDocument[]
  readonly fileName: string
  readonly pageCount: number
}

export interface PrintOutputSettings {
  readonly deviceName: string | null
  readonly copies: number
  readonly collate: boolean
  /// 1-based inclusive job page range; null prints every page.
  readonly pages: { readonly from: number; readonly to: number } | null
}

/// What the Print dialog needs from the App; built fresh per open.
export interface PrintPreviewHost {
  readonly browserPrintDialog?: boolean
  readonly setup: EffectivePageSetup
  readonly marginsPreset: 'normal' | 'wide' | 'narrow' | 'custom'
  readonly hasSelection: boolean
  readonly chartSheet: boolean
  readonly sheetCount: number
  buildJob(range: PrintRange, overrides: PageSetupJournalState): Promise<PrintJob>
  listPrinters(): Promise<PrinterInfo[]>
  /// Resolve with the status message to show.
  print(job: PrintJob, output: PrintOutputSettings): Promise<string>
  exportPdf(job: PrintJob, pages: PrintOutputSettings['pages'], fileName?: string): Promise<string>
  /// Persists one dialog setting as a Page Layout command (`orientation:landscape`).
  applySetting(rest: string): void
  setMessage(message: string): void
}

/// null (after a status message) when the workbook is not ready to print.
export function createPrintPreviewHost(
  ctx: PageLayoutContext,
  selection?: { sheetId: string; areas: readonly string[] },
): PrintPreviewHost | null {
  const runtime = ctx.univerRef.current
  const workbook = runtime?.univerAPI.getActiveWorkbook()
  const worksheet = workbook?.getActiveSheet()
  if (!runtime || !workbook || !worksheet) {
    ctx.setMessage(t('appActiveSheetUnavailable'))
    return null
  }
  const state = ctx.lazyWorkbookRef.current
  if (state && !state.flags.preloadComplete) {
    ctx.setMessage(t('appPrintNeedsFullLoad'))
    return null
  }
  const sheetId = worksheet.getSheetId()
  if (selection && selection.sheetId !== sheetId) return null
  const journal = state?.editJournal.pageSetup.get(sheetId) ?? {}
  const browserPrintDialog = window.desktopApi.browserPrintDialog === true
  const fileSetup = state ? state.sheetFilePageSetups.get(printSettingsSheetId(state, sheetId)) ?? null : null
  const fileSheet = state?.file.sheets.find((sheet) => sheet.id === sheetId)
  const setup = resolveEffectivePageSetup(
    journal,
    fileSetup,
    {
      ...(fileSheet?.printArea === undefined ? {} : { printArea: fileSheet.printArea }),
      ...(fileSheet?.printTitles === undefined ? {} : { printTitles: fileSheet.printTitles }),
    },
    state?.editJournal.structuralOps.get(sheetId) ?? [],
  )
  const chartSheet = fileSheet?.chartSheet === true
  const selectionAreas = chartSheet ? [] : selection?.areas ?? selectedPrintAreas(worksheet)
  const printableSheets = () =>
    workbook
      .getSheets()
      .filter(
        (sheet) =>
          !sheet.isSheetHidden() &&
          !(state && isSheetRemoved(state.editJournal, sheet.getSheetId())),
      )
  const baseName = (state?.file.name ?? 'Book1').replace(/\.[^.]+$/, '')
  const include = (pages: PrintOutputSettings['pages']) =>
    pages === null ? undefined : (page: number) => page >= pages.from && page <= pages.to
  return {
    setup,
    browserPrintDialog,
    marginsPreset: journal.margins ?? (fileSetup?.margins === undefined ? 'normal' : 'custom'),
    hasSelection: selectionAreas.length > 0,
    chartSheet,
    sheetCount: printableSheets().length,
    async buildJob(range, overrides) {
      if (range === 'selection' && selectionAreas.length === 0) {
        throw new PrintError(t('appSelectPrintRange'))
      }
      const now = new Date()
      const sheets = range === 'workbook' ? printableSheets() : [worksheet]
      const documents: SheetPrintDocument[] = []
      for (const sheet of sheets) {
        const isActive = sheet.getSheetId() === sheetId
        documents.push(
          await sheetPrintDocument(
            ctx,
            state,
            sheet,
            isActive ? overrides : {},
            range === 'selection' ? selectionAreas : null,
            now,
            isActive,
          ),
        )
      }
      const pageCount = documents.reduce((sum, document) => sum + document.pages.length, 0)
      if (pageCount === 0) throw new PrintError(t('appPrintNothing'))
      return { documents, fileName: `${baseName}.pdf`, pageCount }
    },
    listPrinters: () => window.desktopApi.listPrinters(),
    async print(job, output) {
      const request = printRequest(job.documents, job.fileName, include(output.pages))
      const result = await window.desktopApi.printWorkbook({
        ...request,
        ...(output.deviceName === null ? {} : { deviceName: output.deviceName }),
        copies: output.copies,
        collate: output.collate,
      })
      if (result.ok) return browserPrintDialog ? t('dlgPrintSystemDialog') : t('appPrintSent')
      return result.error === undefined ? t('appPrintCanceled') : t('appPrintFailed')
    },
    async exportPdf(job, pages, fileName = job.fileName) {
      const request = printRequest(job.documents, fileName, include(pages))
      if (browserPrintDialog) {
        const result = await window.desktopApi.printWorkbook(request)
        return result.ok ? t('dlgPrintSystemDialog') : t('appPdfExportFailed')
      }
      const result = await window.desktopApi.exportPdf(request)
      return result.canceled ? t('appPdfCanceled') : t('appPdfExported', { path: result.path })
    },
    applySetting: (rest) => handlePageLayoutCommand(ctx, rest),
    setMessage: ctx.setMessage,
  }
}

const FULL_LOAD_TIMEOUT_MS = 180_000

/// Print and PDF export lay out every cell, so a streamed workbook is fully
/// loaded first (the same load as the Load-all prompt, joined if one already
/// runs) instead of refusing and leaving the user to wait and retry. `notLoaded`
/// is the status shown while it runs. False (after a status message) when the
/// workbook is too large to load, the load failed or timed out, or the user
/// switched workbooks meanwhile.
async function loadWorkbookForPrint(
  ctx: PageLayoutContext,
  state: LazyWorkbookState,
  messages: { readonly notLoaded: string; readonly failed: string },
): Promise<boolean> {
  if (state.flags.preloadComplete) return true
  if (!fitsFullLoad(workbookCellCounts(state.file.sheets))) {
    ctx.setMessage(t('appPrintWorkbookTooLarge'))
    return false
  }
  const runtime = ctx.univerRef.current
  if (!runtime) {
    ctx.setMessage(messages.failed)
    return false
  }
  ctx.setMessage(messages.notLoaded)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), FULL_LOAD_TIMEOUT_MS)
  })
  const settled = startFullLoad(runtime, ctx.lazyWorkbookRef, ctx.setMessage).then(
    () => 'settled' as const,
    () => 'failed' as const,
  )
  const outcome = await Promise.race([settled, timeout]).finally(() => clearTimeout(timer))
  // The workbook was replaced: whatever replaced it owns the status line.
  if (ctx.lazyWorkbookRef.current !== state) return false
  if (outcome !== 'settled' || !state.flags.preloadComplete) {
    ctx.setMessage(messages.failed)
    return false
  }
  return true
}

async function prepareWorkbookForPrint(
  ctx: PageLayoutContext,
  state: LazyWorkbookState | null,
  messages: { readonly notLoaded: string; readonly failed: string },
): Promise<ActiveWorkbook | null> {
  const runtime = ctx.univerRef.current
  const workbook = runtime?.univerAPI.getActiveWorkbook()
  if (!runtime || !workbook?.getActiveSheet()) {
    ctx.setMessage(t('appActiveSheetUnavailable'))
    return null
  }
  const id = workbook.getId()
  const stillCurrent = () =>
    ctx.univerRef.current === runtime &&
    ctx.lazyWorkbookRef.current === state &&
    runtime.univerAPI.getActiveWorkbook()?.getId() === id
  try {
    if (workbook.isCellEditing()) {
      const accepted = await workbook.endEditingAsync(true)
      if (!stillCurrent()) return null
      if (!accepted) {
        ctx.setMessage(messages.failed)
        return null
      }
    }
    if (state && !(await loadWorkbookForPrint(ctx, state, messages))) return null
    if (!stillCurrent()) return null
    await settleFormulas(runtime)
    return stillCurrent() ? workbook : null
  } catch {
    if (stillCurrent()) ctx.setMessage(messages.failed)
    return null
  }
}

/// File → Print: loads a streamed workbook and settles its formulas first,
/// then opens the Print dialog's host; null (after a status message) when it
/// cannot be opened.
export async function openPrintPreviewHost(
  ctx: PageLayoutContext,
): Promise<PrintPreviewHost | null> {
  const state = ctx.lazyWorkbookRef.current
  // Accepting the cell edit can advance the grid selection to the next row.
  const sheet = ctx.univerRef.current?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  const selection = sheet ? { sheetId: sheet.getSheetId(), areas: selectedPrintAreas(sheet) } : undefined
  const workbook = await prepareWorkbookForPrint(ctx, state, {
    notLoaded: t('appPrintNeedsFullLoad'),
    failed: t('appPrintFailed'),
  })
  if (!workbook) return null
  const activeId = workbook.getActiveSheet()?.getSheetId()
  if (state && activeId) {
    const settingsId = printSettingsSheetId(state, activeId)
    if (settingsId !== activeId || state.file.sheets.some(sheet => sheet.id === activeId && sheet.chartSheet)) {
      await ensureSheetFileState(state, settingsId, ctx.lazyWorkbookRef)
    }
  }
  if (ctx.lazyWorkbookRef.current !== state) return null
  return createPrintPreviewHost(ctx, selection)
}

/// The active sheet laid out as print HTML with its Page Layout settings, or
/// null (after a status message) when the workbook is not ready for it.
async function activeSheetPrintPayload(
  ctx: PageLayoutContext,
  messages: { readonly notLoaded: string; readonly preparing: string; readonly failed: string },
): Promise<WorkbookExportPdfRequest | null> {
  const state = ctx.lazyWorkbookRef.current
  const workbook = await prepareWorkbookForPrint(ctx, state, messages)
  const worksheet = workbook?.getActiveSheet()
  if (!worksheet) return null

  ctx.setMessage(messages.preparing)
  const sheetId = worksheet.getSheetId()
  const document = await sheetPrintDocument(ctx, state, worksheet, {}, null, new Date(), true)
  const current = ctx.univerRef.current?.univerAPI.getActiveWorkbook()
  if (ctx.lazyWorkbookRef.current !== state || current?.getId() !== workbook?.getId() ||
      current?.getActiveSheet()?.getSheetId() !== sheetId) return null
  return printRequest([document], `${document.fileName}.pdf`)
}

/// Every visible, non-removed sheet laid out in order: the headless export's
/// PDF stands for the whole file, including drawings on inactive sheets.
async function workbookPrintPayload(
  ctx: PageLayoutContext,
  messages: { readonly notLoaded: string; readonly preparing: string; readonly failed: string },
): Promise<WorkbookExportPdfRequest | null> {
  const state = ctx.lazyWorkbookRef.current
  const current = await prepareWorkbookForPrint(ctx, state, messages)
  if (!current) return null
  ctx.setMessage(messages.preparing)
  const activeId = current.getActiveSheet()?.getSheetId()
  const sheets = current
    .getSheets()
    .filter(
      (sheet) =>
        !sheet.isSheetHidden() && !(state && isSheetRemoved(state.editJournal, sheet.getSheetId())),
    )
  const now = new Date()
  const documents: SheetPrintDocument[] = []
  for (const sheet of sheets) {
    if (ctx.lazyWorkbookRef.current !== state) return null
    documents.push(await sheetPrintDocument(ctx, state, sheet, {}, null, now, sheet.getSheetId() === activeId))
  }
  const baseName = (state?.file.name ?? 'Book1').replace(/\.[^.]+$/, '')
  return printRequest(documents, `${baseName}.pdf`)
}

/// Lays the active sheet out as HTML with its Page Layout settings and asks
/// the main process to render the PDF (hidden window + save dialog).
/// `outPath` (headless export only) skips the dialog and prints every visible
/// sheet after the formula engine has settled; resolves true when a PDF was
/// written.
export async function handleExportPdf(ctx: PageLayoutContext, outPath?: string): Promise<boolean> {
  try {
    const messages = {
      notLoaded: t('appPdfNeedsFullLoad'),
      preparing: t('appPdfRendering'),
      failed: t('appPdfExportFailed'),
    }
    const payload = outPath
      ? await workbookPrintPayload(ctx, messages)
      : await activeSheetPrintPayload(ctx, messages)
    if (!payload) return false
    if (!outPath && window.desktopApi.browserPrintDialog) {
      const result = await window.desktopApi.printWorkbook(payload)
      ctx.setMessage(result.ok ? t('dlgPrintSystemDialog') : t('appPdfExportFailed'))
      return false // The browser does not report whether a file was saved.
    }
    const result = await window.desktopApi.exportPdf({
      ...payload,
      ...(outPath ? { outPath } : {}),
    })
    ctx.setMessage(
      result.canceled ? t('appPdfCanceled') : t('appPdfExported', { path: result.path }),
    )
    return !result.canceled
  } catch (error: unknown) {
    ctx.setMessage(error instanceof Error ? error.message : t('appPdfExportFailed'))
    return false
  }
}

/// The floating visuals of the sheet with their float DOM laid out. Install
/// runs on a timer after load and after viewport changes, so an export that
/// follows the load closely (headless) asks for it and waits for the frames
/// of every visual that is not deleted; visuals without a frame never
/// install, hence the timeout.
async function settledVisualFrames(
  ctx: PageLayoutContext,
  state: LazyWorkbookState | null,
  sheetId: string,
): Promise<readonly InstalledVisualFrame[]> {
  const expected = state
    ? [...state.file.visuals, ...state.editJournal.visualAdds].filter(
        (visual) =>
          visual.sheetId === sheetId && !state.editJournal.visualEdits.get(visual.id)?.remove,
      ).length
    : 0
  if (expected === 0) return []
  if (installedVisualFrames(sheetId).length < expected) {
    ctx.requestVisualInstall?.()
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && installedVisualFrames(sheetId).length < expected) {
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  }
  const frames = installedVisualFrames(sheetId)
  await settleVisualNodes(document, frames)
  return frames
}

/// Fetches the file's `&G` header/footer pictures as data URLs, keyed by
/// VML slot. Metafiles rasterize to PNG (Chromium cannot paint EMF/WMF); a
/// picture that fails to load is left out — its `&G` then prints nothing,
/// which is also what Excel shows for a slot without a picture.
async function loadHeaderFooterPictures(
  sessionId: string,
  slots: readonly HeaderFooterPictureSlot[],
): Promise<Map<string, HeaderFooterPictureImage>> {
  const pictures = new Map<string, HeaderFooterPictureImage>()
  await Promise.all(
    slots.map(async (slot) => {
      try {
        const media = await window.desktopApi.readWorkbookMedia({ sessionId, visualId: slot.id })
        const dataUrl = isMetafileMime(media.mediaType)
          ? await metafileToDataUrl(base64ToBytes(media.base64), media.mediaType)
          : `data:${media.mediaType};base64,${media.base64}`
        if (dataUrl) {
          pictures.set(slot.position, { dataUrl, widthPt: slot.widthPt, heightPt: slot.heightPt })
        }
      } catch (reason: unknown) {
        console.warn(`header/footer picture unavailable (${slot.position})`, reason)
      }
    }),
  )
  return pictures
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}
