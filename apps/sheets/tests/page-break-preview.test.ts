import { describe, expect, it } from 'vitest'

import {
  createEditJournal,
  recordPageSetup,
  recordSheetDuplicate,
  recordSheetInsert,
  recordStructuralOp,
} from '../src/renderer/edit-journal'
import {
  computePageBoundaries,
  effectivePageBreaks,
  installPageBreakPreview,
  printablePagePt,
} from '../src/renderer/page-break-preview'
import { resolveEffectivePageSetup } from '../src/renderer/print-settings'
import { t } from '../src/renderer/i18n/locale'
import type { LazyWorkbookState, UniverRuntime, UniverWorksheet } from '../src/renderer/univer-state'

describe('printablePagePt', () => {
  it('defaults to A4 portrait with normal margins', () => {
    const page = printablePagePt(resolveEffectivePageSetup({}, null, null))
    expect(page.width).toBeCloseTo((8.27 - 1.4) * 72, 5)
    expect(page.height).toBeCloseTo((11.69 - 1.5) * 72, 5)
  })

  it('swaps the axes in landscape and honors paper/margin choices', () => {
    const page = printablePagePt(resolveEffectivePageSetup({ paperSize: 1, orientation: 'landscape', margins: 'narrow' }, null, null))
    expect(page.width).toBeCloseTo((11 - 0.5) * 72, 5)
    expect(page.height).toBeCloseTo((8.5 - 1.5) * 72, 5)
  })

  it('uses the same one-point minimum as printing when margins consume the page', () => {
    const margins = { left: 3, right: 3, top: 1, bottom: 1, header: 0, footer: 0 }
    const setup = resolveEffectivePageSetup({}, { paperSize: 6, margins }, null)
    expect(printablePagePt(setup)).toEqual({ width: 1, height: 6.5 * 72 })
  })

  it('uses saved landscape Folio dimensions and custom margins until overridden', () => {
    const file = {
      paperSize: 14, orientation: 'landscape' as const,
      margins: { left: 1, right: 0.5, top: 0.25, bottom: 0.5, header: 0.1, footer: 0.1 },
    }
    expect(printablePagePt(resolveEffectivePageSetup({}, file, null))).toEqual({
      width: (13 - 1.5) * 72, height: (8.5 - 0.75) * 72,
    })
    expect(printablePagePt(resolveEffectivePageSetup({ orientation: 'portrait' }, file, null))).toEqual({
      width: (8.5 - 1.5) * 72, height: (13 - 0.75) * 72,
    })
  })
})

describe('page watermarks', () => {
  it.each([
    ['overThenDown', [[0, 0], [0, 2], [0, 4], [1, 0], [1, 2], [1, 4]]],
    ['downThenOver', [[0, 0], [1, 0], [0, 2], [1, 2], [0, 4], [1, 4]]],
  ] as const)('numbers the sheet in %s order starting at its printed page number', (pageOrder, starts) => {
    type WatermarkComponent = () => { props: { children: string } }
    const components = new Map<string, WatermarkComponent>()
    const labels: { start: number[]; text: string }[] = []
    const runtime = {
      univerAPI: {
        registerComponent(key: string, render: WatermarkComponent) {
          components.set(key, render)
          return { dispose() {} }
        },
      },
    } as unknown as UniverRuntime
    const worksheet = {
      getLastRow: () => 1, getLastColumn: () => 5,
      getRowHeight: () => 20, getColumnWidth: () => 40,
      getRange: (row: number, column: number) => [row, column],
      addFloatDomToRange(start: number[], { componentKey }: { componentKey: string }) {
        if (componentKey.includes('-page-')) labels.push({ start, text: components.get(componentKey)!().props.children })
      },
    } as unknown as UniverWorksheet
    installPageBreakPreview(runtime, worksheet, resolveEffectivePageSetup({}, { pageOrder, firstPageNumber: 8 }, null),
      { rowBreaks: [1], colBreaks: [2, 4] }, { rows: 2, columns: 6 }, 'sheet')
    expect(labels).toEqual(starts.map((start, index) => ({ start, text: t('appPageWatermark', { page: 8 + index }) })))
  })
})

describe('fit-to-height preview', () => {
  it.each([
    [1, [], [0]],
    [2, [], [0, 3]],
    [0, [], [0, 2, 4]],
    [0, [1, 3], [0, 4]],
  ] as const)('lays out a tall sheet with a height budget of %i and hidden rows %j', (fitToHeight, hiddenRows, expectedRows) => {
    const hidden = new Set<number>(hiddenRows)
    const pageStarts: number[][] = []
    const runtime = { univerAPI: { registerComponent: () => ({ dispose() {} }) } } as unknown as UniverRuntime
    const worksheet = {
      getLastRow: () => 4, getLastColumn: () => 1,
      getSheet: () => ({ getRowVisible: (row: number) => !hidden.has(row), getColVisible: () => true }),
      getRowHeight: () => 410, getColumnWidth: () => 50,
      getRange: (row: number, column: number) => [row, column],
      addFloatDomToRange(start: number[], { componentKey }: { componentKey: string }) {
        if (componentKey.includes('-page-')) pageStarts.push(start)
      },
    } as unknown as UniverWorksheet
    const setup = resolveEffectivePageSetup({}, { fitToPage: true, fitToWidth: 0, fitToHeight }, null)
    installPageBreakPreview(runtime, worksheet, setup, { rowBreaks: [1], colBreaks: [1] },
      { rows: 5, columns: 2 }, 'sheet')
    expect(pageStarts).toEqual(expectedRows.map(row => [row, 0]))
  })
})

describe('computePageBoundaries', () => {
  // 100px rows are 75pt scaled at 1; a 200pt page fits two rows.
  const rows100 = () => 100

  it('places automatic boundaries where the next row would overflow', () => {
    const boundaries = computePageBoundaries(rows100, 7, 200, 1, [])
    expect(boundaries).toEqual([
      { index: 2, manual: false },
      { index: 4, manual: false },
      { index: 6, manual: false },
    ])
  })

  it('manual breaks reset the accumulator and suppress the auto break there', () => {
    const boundaries = computePageBoundaries(rows100, 6, 200, 1, [1])
    expect(boundaries).toEqual([
      { index: 1, manual: true },
      { index: 3, manual: false },
      { index: 5, manual: false },
    ])
  })

  it('scale stretches page capacity and out-of-range manual ids are dropped', () => {
    expect(computePageBoundaries(rows100, 4, 200, 0.5, [0, 9])).toEqual([])
  })

  it('an oversized single row never yields a boundary at index 0', () => {
    expect(computePageBoundaries(() => 1000, 2, 200, 1, [])).toEqual([{ index: 1, manual: false }])
  })
})

function stateWith(setup: (state: LazyWorkbookState) => void): LazyWorkbookState {
  const state = {
    editJournal: createEditJournal(),
    sheetPageBreaks: new Map(),
  } as unknown as LazyWorkbookState
  setup(state)
  return state
}

describe('effectivePageBreaks', () => {
  it('is null before the sheet finishes indexing', () => {
    const state = stateWith(() => undefined)
    expect(effectivePageBreaks(state, 'sheet-1')).toBeNull()
  })

  it('prefers the journal set over the file set per axis', () => {
    const state = stateWith((current) => {
      current.sheetPageBreaks.set('sheet-1', { rowBreaks: [5], colBreaks: [2] })
      recordPageSetup(current.editJournal, 'sheet-1', { rowBreaks: [9] })
    })
    expect(effectivePageBreaks(state, 'sheet-1')).toEqual({ rowBreaks: [9], colBreaks: [2] })
  })

  it('inherits file breaks through copy chains and uses each copy’s own edits', () => {
    const state = stateWith(current => {
      current.sheetPageBreaks.set('source', { rowBreaks: [5], colBreaks: [3] })
      recordSheetDuplicate(current.editJournal, 'copy', 'Copy', 'source')
      recordSheetDuplicate(current.editJournal, 'archive', 'Archive', 'copy')
      recordPageSetup(current.editJournal, 'source', { rowBreaks: [] })
      recordStructuralOp(current.editJournal, 'archive', { kind: 'insert-rows', index: 2, count: 2 })
    })
    expect(effectivePageBreaks(state, 'copy')).toEqual({ rowBreaks: [5], colBreaks: [3] })
    expect(effectivePageBreaks(state, 'archive')).toEqual({ rowBreaks: [7], colBreaks: [3] })
  })

  it('distinguishes an unindexed source from an unsaved blank sheet', () => {
    const state = stateWith(current => {
      recordSheetDuplicate(current.editJournal, 'copy', 'Copy', 'source')
      recordSheetInsert(current.editJournal, 'new', 'New')
      recordSheetDuplicate(current.editJournal, 'blank-copy', 'Blank Copy', 'new')
    })
    expect(effectivePageBreaks(state, 'copy')).toBeNull()
    expect(effectivePageBreaks(state, 'blank-copy')).toEqual({ rowBreaks: [], colBreaks: [] })
  })

  it('shifts file breaks through structural ops and drops deleted ones', () => {
    const state = stateWith((current) => {
      current.sheetPageBreaks.set('sheet-1', { rowBreaks: [5, 10], colBreaks: [] })
      recordStructuralOp(
        current.editJournal,
        'sheet-1',
        { kind: 'remove-rows', index: 4, count: 3 },
        'Sheet1',
      )
    })
    // Row 5 fell inside the deleted band; row 10 shifts up by 3.
    expect(effectivePageBreaks(state, 'sheet-1')).toEqual({ rowBreaks: [7], colBreaks: [] })
  })
})
