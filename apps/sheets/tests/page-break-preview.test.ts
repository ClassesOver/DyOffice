import { describe, expect, it } from 'vitest'

import {
  createEditJournal,
  recordPageSetup,
  recordSheetDuplicate,
  recordSheetInsert,
  recordStructuralOp,
} from '../src/renderer/edit-journal'
import {
  effectivePageBreaks,
  installPageBreakPreview,
} from '../src/renderer/page-break-preview'
import { printablePagePt } from '../src/renderer/print-layout'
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

type Layer = { className: string; children?: string }
type LayerComponent = () => { props: Layer }

function gridLayers(
  setup: ReturnType<typeof resolveEffectivePageSetup>,
  breaks: { rowBreaks: number[]; colBreaks: number[] },
  rows: number, columns: number, rowHeight: number, columnWidth: number,
) {
  const layers: (Layer & { range: number[] })[] = []
  const components = new Map<string, LayerComponent>()
  const runtime = {
    univerAPI: {
      registerComponent(key: string, render: LayerComponent) {
        components.set(key, render)
        return { dispose() {} }
      },
    },
  } as unknown as UniverRuntime
  const worksheet = {
    getLastRow: () => rows - 1, getLastColumn: () => columns - 1,
    getRowHeight: () => rowHeight, getColumnWidth: () => columnWidth,
    getRange: (...range: number[]) => range,
    addFloatDomToRange(range: number[], { componentKey }: { componentKey: string }) {
      layers.push({ range, ...components.get(componentKey)!().props })
    },
  } as unknown as UniverWorksheet
  installPageBreakPreview(runtime, worksheet, setup, breaks, { rows, columns }, 'sheet')
  return (name: string) => layers.filter(layer => layer.className.includes(name))
}

describe('page watermarks', () => {
  it('reserves titles outside the print areas and confines breaks to each area', () => {
    const setup = resolveEffectivePageSetup({}, { firstPageNumber: 7, pageOrder: 'overThenDown' }, {
      printArea: 'Sheet1!$C$3:$E$5,Sheet1!$G$7',
      printTitles: 'Sheet1!$1:$1,Sheet1!$A:$A',
    })
    const byClass = gridLayers(setup, { rowBreaks: [1, 3], colBreaks: [6] }, 11, 11, 320, 210)
    expect(byClass('outline').map(layer => layer.range)).toEqual([[2, 2, 3, 3], [6, 6, 1, 1]])
    expect(byClass('page-break-row')).toEqual([
      { range: [3, 2, 1, 3], className: 'page-break-line page-break-row manual' },
    ])
    expect(byClass('page-break-col')).toEqual([
      { range: [2, 4, 3, 1], className: 'page-break-line page-break-col' },
    ])
    const pages = byClass('watermark')
    expect(pages.map(layer => layer.range)).toEqual([
      [2, 2, 1, 2], [2, 4, 1, 1], [3, 2, 2, 2], [3, 4, 2, 1], [6, 6, 1, 1],
    ])
    expect(pages.map(layer => layer.children)).toEqual([7, 8, 9, 10, 11].map(page => t('appPageWatermark', { page })))
  })

  it('repeats the first row on later pages and keeps a separate titles-only area', () => {
    const setup = resolveEffectivePageSetup({}, null, {
      printArea: 'A1:C6,E1:F1',
      printTitles: '1:1',
    })
    const byClass = gridLayers(setup, { rowBreaks: [], colBreaks: [] }, 6, 6, 320, 40)
    expect(byClass('page-break-row').map(layer => layer.range)).toEqual([[3, 0, 1, 3], [5, 0, 1, 3]])
    expect(byClass('watermark').map(layer => layer.range)).toEqual([
      [1, 0, 2, 3], [3, 0, 2, 3], [5, 0, 1, 3], [0, 4, 1, 2],
    ])
  })

  it.each([
    ['overThenDown', [[0, 0], [0, 2], [0, 4], [1, 0], [1, 2], [1, 4]]],
    ['downThenOver', [[0, 0], [1, 0], [0, 2], [1, 2], [0, 4], [1, 4]]],
  ] as const)('numbers the sheet in %s order starting at its printed page number', (pageOrder, starts) => {
    const setup = resolveEffectivePageSetup({}, { pageOrder, firstPageNumber: 8 }, null)
    const pages = gridLayers(setup, { rowBreaks: [1], colBreaks: [2, 4] }, 2, 6, 20, 40)('watermark')
    expect(pages.map(layer => layer.range.slice(0, 2))).toEqual(starts)
    expect(pages.map(layer => layer.children)).toEqual(starts.map((_, index) => t('appPageWatermark', { page: 8 + index })))
  })

  it('limits layers on a huge area without materializing every page', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: 'A1:XFD1048576' })
    const byClass = gridLayers(setup, { rowBreaks: [], colBreaks: [] }, 1, 1, 1200, 1000)
    expect(byClass('watermark')).toHaveLength(60)
    expect(byClass('page-break-row')).toHaveLength(200)
    expect(byClass('page-break-col')).toHaveLength(200)
    expect(byClass('outline')[0]?.range).toEqual([0, 0, 20000, 2000])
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

describe('page break lines', () => {
  // A4 with normal margins holds two 400px (300pt) rows at 100%.
  it.each([
    [7, 100, [], [[2, false], [4, false], [6, false]]],
    [6, 100, [1], [[1, true], [3, false], [5, false]]],
    [4, 50, [0, 9], []],
    [2, 200, [], [[1, false]]],
  ] as const)('respects the scale and manual breaks for %i rows at %i%%', (rows, scale, manual, expected) => {
    const setup = resolveEffectivePageSetup({ scale }, null, null)
    const layers = gridLayers(setup, { rowBreaks: [...manual], colBreaks: [] }, rows, 1, 400, 40)
    expect(layers('page-break-row').map(({ range, className }) => [range[0], className.includes('manual')])).toEqual(expected)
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
