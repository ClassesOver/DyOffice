import { BorderStyleTypes } from '@univerjs/core'
import { describe, expect, it } from 'vitest'

import { shiftDefinedNames } from '@genoffice/xlsx-gateway/gateway/xlsx-structure'
import {
  createEditJournal,
  recordPageSetup,
  recordStructuralOp,
  toSavePageSetupStates,
} from '../src/renderer/edit-journal'
import {
  assemblePrintHtml,
  buildSheetPrintPayload,
  layoutSheetPrint,
  pageVariant,
  renderHeaderFooterSection,
  sectionPictures,
} from '../src/renderer/print-html'
import {
  decodeHeaderFooter,
  printAreasFromFormula,
  printTitleColumnsFromFormula,
  printTitleRowsFromFormula,
  resolveEffectivePageSetup,
  type EffectivePageSetup,
} from '../src/renderer/print-settings'
import type { PrintWorksheet } from '../src/renderer/print-html'
import type { PrintVisualSnapshot } from '../src/renderer/print-visuals'

describe('decodeHeaderFooter', () => {
  it('splits left/center/right sections and keeps resolvable field codes', () => {
    expect(decodeHeaderFooter('&L&A&CSeite &P von &N')).toEqual({
      left: '&A',
      center: 'Seite &P von &N',
    })
  })

  it('defaults unmarked text to the center section', () => {
    expect(decodeHeaderFooter('Quarterly Report')).toEqual({ center: 'Quarterly Report' })
  })

  it('strips font, size, color and unsupported codes', () => {
    expect(decodeHeaderFooter('&C&"Broadway,Bold Italic"&12&KFF0000Big &BRed&B Title&Z')).toEqual({
      center: 'Big Red Title',
    })
    expect(decodeHeaderFooter('&C&OOut&O &HShade&H')).toEqual({ center: 'Out Shade' })
  })

  it('drops the path code but keeps the file and picture codes', () => {
    expect(decodeHeaderFooter('&C&P / &N&R&Z&F&G')).toEqual({
      center: '&P / &N',
      right: '&F&G',
    })
    expect(decodeHeaderFooter('&L&G')).toEqual({ left: '&G' })
  })

  it('keeps escaped ampersands verbatim', () => {
    expect(decodeHeaderFooter('&LProfit && Loss')).toEqual({ left: 'Profit && Loss' })
  })

  it('returns null when everything strips away', () => {
    expect(decodeHeaderFooter('&L&Z')).toBeNull()
    expect(decodeHeaderFooter('')).toBeNull()
  })

  it('accepts lowercase section markers', () => {
    expect(decodeHeaderFooter('&lLeft&rRight')).toEqual({ left: 'Left', right: 'Right' })
  })

  it('keeps the character after an unrecognised code as literal text', () => {
    expect(decodeHeaderFooter('Tom&Jerry')).toEqual({ center: 'Tom&Jerry' })
    expect(decodeHeaderFooter('R&D')).toEqual({ center: 'R&D' })
    expect(decodeHeaderFooter('Tom & Jerry')).toEqual({ center: 'Tom & Jerry' })
    expect(decodeHeaderFooter('&L50% & up')).toEqual({ left: '50% & up' })
    expect(decodeHeaderFooter('&LProfit && Loss')).toEqual({ left: 'Profit && Loss' })
    expect(decodeHeaderFooter('&C&P of &N in &F')).toEqual({ center: '&P of &N in &F' })
    expect(decodeHeaderFooter('&C&"Broadway,Bold"&12&KFF0000Big &BRed&B Title&Z')).toEqual({
      center: 'Big Red Title',
    })
    expect(decodeHeaderFooter('A&B')).toEqual({ center: 'A' })
  })
})

describe('printAreasFromFormula', () => {
  it('parses a quoted sheet-qualified absolute range', () => {
    expect(printAreasFromFormula("'W PS Mustermann Hans'!$A$1:$K$84")).toEqual(['A1:K84'])
  })

  it('parses multiple areas and quoted commas', () => {
    expect(printAreasFromFormula("'a,b'!$A$1:$B$2,'a,b'!$D$3:$E$4")).toEqual(['A1:B2', 'D3:E4'])
  })

  it('expands a single-cell area', () => {
    expect(printAreasFromFormula('Sheet1!$B$2')).toEqual(['B2:B2'])
  })

  it('reads whole rows and columns within the worksheet grid', () => {
    expect(printAreasFromFormula("'S'!$A:$XFD,'S'!$1:$1048576")).toEqual(['A:XFD', '1:1048576'])
    expect(printAreasFromFormula("'S'!$XFD:$XFE")).toEqual([])
    expect(printAreasFromFormula("'S'!$0:$2")).toEqual([])
    expect(printAreasFromFormula("'S'!#REF!")).toEqual([])
  })

  it('skips #REF! parts but keeps the used-range fallback for uncroppable ones', () => {
    expect(printAreasFromFormula("'S'!$A$1:$B$2,'S'!$D:$C")).toEqual(['A1:B2', 'C:D'])
    expect(printAreasFromFormula("'S'!$A$1:$B$2,'S'!$C:$D4")).toEqual([])
    expect(printAreasFromFormula("'S'!#REF!,'S'!$D$3")).toEqual(['D3:D3'])
  })

  it('keeps print areas on quoted sheet names containing an error-like string', () => {
    expect(printAreasFromFormula("'O''Brien, #REF!'!$B$2:$B$3,#REF!")).toEqual(['B2:B3'])
  })

  it('falls back to the used range for addresses outside the worksheet grid', () => {
    expect(printAreasFromFormula("'S'!$A$0:$B$2")).toEqual([])
    expect(printAreasFromFormula("'S'!$A$1048577")).toEqual([])
    expect(printAreasFromFormula("'S'!$XFE$1:$XFE$2")).toEqual([])
    expect(printAreasFromFormula("'S'!$XFD$1048576")).toEqual(['XFD1048576:XFD1048576'])
  })

  it('returns [] when absent', () => {
    expect(printAreasFromFormula(undefined)).toEqual([])
  })

  it('normalises an area whose corners are reversed', () => {
    expect(printAreasFromFormula("'S'!$B$4:$A$1")).toEqual(['A1:B4'])
    expect(printAreasFromFormula("'S'!$D$3:$B$9")).toEqual(['B3:D9'])
    expect(printAreasFromFormula("'S'!$B$2:$B$2")).toEqual(['B2:B2'])
  })
})

describe('printTitleRowsFromFormula', () => {
  it('skips invalid title references while retaining valid grid-edge titles', () => {
    const formula = "'S'!$0:$1,'S'!$1048577:$1048577,#REF!$5:$6,'S'!$1048576:$1048576,'S'!$XFD:$XFE,'S'!$XFD:$XFD"
    expect(printTitleRowsFromFormula(formula)).toBe('1048576:1048576')
    expect(printTitleColumnsFromFormula(formula)).toBe('XFD:XFD')
  })

  it('extracts the repeated row span', () => {
    expect(printTitleRowsFromFormula("'S'!$17:$17")).toBe('17:17')
  })

  it('skips a column-repeat part and finds the rows', () => {
    expect(printTitleRowsFromFormula("'S'!$A:$B,'S'!$1:$3")).toBe('1:3')
  })

  it('drops spans beyond the layout title cap', () => {
    expect(printTitleRowsFromFormula("'S'!$1:$40")).toBeNull()
  })

  it('returns null when absent or column-only', () => {
    expect(printTitleRowsFromFormula(undefined)).toBeNull()
    expect(printTitleRowsFromFormula("'S'!$A:$B")).toBeNull()
  })
})

describe('resolveEffectivePageSetup', () => {
  it('defaults to A4 portrait at 100% with normal margins', () => {
    const setup = resolveEffectivePageSetup({}, null, null)
    expect(setup.orientation).toBe('portrait')
    expect(setup.paperSize).toBe(9)
    expect(setup.scale).toBe(100)
    expect(setup.fitToPage).toBe(false)
    expect(setup.margins).toEqual({
      left: 0.7,
      right: 0.7,
      top: 0.75,
      bottom: 0.75,
      header: 0.3,
      footer: 0.3,
    })
    expect(setup.printAreas).toEqual([])
    expect(setup.header).toBeNull()
    expect(setup.footer).toBeNull()
  })

  it('applies the saved file settings when the session touched nothing', () => {
    const setup = resolveEffectivePageSetup(
      {},
      {
        orientation: 'landscape',
        paperSize: 1,
        scale: 65,
        margins: { left: 0.98, right: 0.98, top: 5, bottom: 0.79, header: 0, footer: 0.51 },
        printGridlines: true,
        oddFooter: '&CSeite &P von &N',
      },
      { printArea: "'S'!$A$1:$K$84", printTitles: "'S'!$17:$17" },
    )
    expect(setup.orientation).toBe('landscape')
    expect(setup.paperSize).toBe(1)
    expect(setup.scale).toBe(65)
    // margins clamp to the export wire's 3in cap
    expect(setup.margins.top).toBe(3)
    expect(setup.margins.left).toBe(0.98)
    expect(setup.printGridlines).toBe(true)
    expect(setup.printAreas).toEqual(['A1:K84'])
    expect(setup.printTitles).toBe('17:17')
    expect(setup.footer).toEqual({ center: 'Seite &P von &N' })
    expect(setup.header).toBeNull()
    // scaleWithDoc is Excel's default; only an explicit "0" pins the size
    expect(setup.headerFooterScaleWithDoc).toBe(true)
    expect(
      resolveEffectivePageSetup({}, { headerFooterFixedSize: true }, null).headerFooterScaleWithDoc,
    ).toBe(false)
  })

  it('lets the session journal win over the file', () => {
    const setup = resolveEffectivePageSetup(
      {
        orientation: 'portrait',
        printArea: 'B2:C3',
        printTitles: null,
        header: null,
        margins: 'narrow',
      },
      {
        orientation: 'landscape',
        margins: { left: 1, right: 1, top: 1, bottom: 1, header: 0.5, footer: 0.5 },
        oddHeader: '&CFile Header',
      },
      { printArea: "'S'!$A$1:$K$84", printTitles: "'S'!$A:$B,'S'!$1:$2" },
    )
    expect(setup.orientation).toBe('portrait')
    expect(setup.printAreas).toEqual(['B2:C3'])
    expect(setup.printTitles).toBeNull()
    expect(setup.printTitleColumns).toBeNull()
    expect(setup.header).toBeNull()
    expect(setup.margins.left).toBe(0.25)
  })

  it('clears the file print area when the session cleared it', () => {
    const setup = resolveEffectivePageSetup({ printArea: null }, null, {
      printArea: "'S'!$A$1:$K$84",
    })
    expect(setup.printAreas).toEqual([])
  })

  it('omits title rows expanded past the print layout limit while keeping their save range', () => {
    const journal = createEditJournal()
    recordPageSetup(journal, 'sheet-1', { printTitles: '2:22' })
    recordStructuralOp(journal, 'sheet-1', { kind: 'insert-rows', index: 2, count: 1 })
    const [pending] = toSavePageSetupStates(journal)

    expect(pending?.printTitles).toBe('2:23')
    const setup = resolveEffectivePageSetup(pending ?? {}, null, {
      printTitles: "'S'!$1:$2",
    })
    expect(setup.printTitles).toBeNull()
  })

  it('keeps file title columns in preview when all pending title rows were deleted', () => {
    const journal = createEditJournal()
    recordPageSetup(journal, 'sheet-1', { printTitles: '2:3' })
    recordStructuralOp(journal, 'sheet-1', { kind: 'remove-rows', index: 1, count: 2 })
    const [pending] = toSavePageSetupStates(journal)
    const setup = resolveEffectivePageSetup(pending ?? {}, null, {
      printTitles: "'S'!$A:$B,'S'!$5:$6",
    })

    expect(setup.printTitles).toBeNull()
    expect(setup.printTitleColumns).toBe('A:B')
  })

  it('keeps title columns cleared when the user sets new title rows before saving', () => {
    const journal = createEditJournal()
    const fileNames = { printTitles: "'S'!$A:$B,'S'!$5:$6" }
    recordPageSetup(journal, 'sheet-1', { printTitles: '3:4' })
    const [replaceRows] = toSavePageSetupStates(journal)
    expect(resolveEffectivePageSetup(replaceRows ?? {}, null, fileNames).printTitleColumns)
      .toBe('A:B')

    recordPageSetup(journal, 'sheet-1', { printTitles: null })
    recordPageSetup(journal, 'sheet-1', { printTitles: '1:1' })
    const [pending] = toSavePageSetupStates(journal)
    const setup = resolveEffectivePageSetup(pending ?? {}, null, fileNames)
    expect(setup.printTitles).toBe('1:1')
    expect(setup.printTitleColumns).toBeNull()
  })

  it('defaults fitToWidth/fitToHeight to one page when the file only sets fitToPage', () => {
    const setup = resolveEffectivePageSetup({}, { fitToPage: true }, null)
    expect(setup.fitToPage).toBe(true)
    expect(setup.fitToWidth).toBe(1)
    expect(setup.fitToHeight).toBe(1)
    const heightOnly = resolveEffectivePageSetup(
      {},
      { fitToPage: true, fitToWidth: 0, fitToHeight: 1 },
      null,
    )
    expect(heightOnly.fitToWidth).toBe(0)
    expect(heightOnly.fitToHeight).toBe(1)
    expect(resolveEffectivePageSetup({}, null, null).firstPage).toBeNull()
    expect(resolveEffectivePageSetup({}, null, null).evenPages).toBeNull()
    expect(resolveEffectivePageSetup({}, null, null).headerFooterPictures).toEqual([])
  })

  it('exposes the first/even page variants only when their flag is set', () => {
    const file = {
      oddHeader: '&L&G&COdd',
      oddFooter: '&P',
      evenHeader: '&CEven',
      firstFooter: '&RFirst &D',
      headerFooterPictures: [
        {
          id: 'hf-picture-0-lh',
          position: 'LH',
          widthPt: 442.5,
          heightPt: 43.5,
          mediaType: 'image/png',
        },
      ],
    }
    const off = resolveEffectivePageSetup({}, file, null)
    expect(off.header).toEqual({ left: '&G', center: 'Odd' })
    expect(off.firstPage).toBeNull()
    expect(off.evenPages).toBeNull()
    expect(off.headerFooterPictures).toEqual(file.headerFooterPictures)

    const on = resolveEffectivePageSetup(
      {},
      { ...file, differentOddEven: true, differentFirst: true },
      null,
    )
    // differentFirst with no firstHeader: page 1 prints no header at all.
    expect(on.firstPage).toEqual({ header: null, footer: { right: 'First &D' } })
    expect(on.evenPages).toEqual({ header: { center: 'Even' }, footer: null })
  })

  it('keeps the file variants when the session edits the odd header', () => {
    const setup = resolveEffectivePageSetup(
      { header: { center: 'Session' }, footer: null },
      { differentFirst: true, oddHeader: '&COdd', firstHeader: '&CFirst', oddFooter: '&P' },
      null,
    )
    expect(setup.header).toEqual({ center: 'Session' })
    expect(setup.footer).toBeNull()
    expect(setup.firstPage).toEqual({ header: { center: 'First' }, footer: null })
  })

  it('shifts the file print area through rows inserted above', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: "'S'!$A$1:$K$84" }, [
      { kind: 'insert-rows', index: 0, count: 2 },
    ])
    expect(setup.printAreas).toEqual(['A3:K86'])
  })

  it('shifts saved whole-axis print areas only along their specified axis', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: "'S'!$B:$C,'S'!$4:$4" }, [
      { kind: 'insert-cols', index: 1, count: 2 },
      { kind: 'remove-rows', index: 1, count: 1 },
    ])
    expect(setup.printAreas).toEqual(['D:E', '3:3'])
  })

  it('shrinks the file print area when a column inside it is deleted', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: "'S'!$A$1:$K$84" }, [
      { kind: 'remove-cols', index: 2, count: 1 },
    ])
    expect(setup.printAreas).toEqual(['A1:J84'])
  })

  it('falls back to the used range when the edits delete the whole area', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: "'S'!$B$2:$C$3" }, [
      { kind: 'remove-rows', index: 1, count: 2 },
    ])
    expect(setup.printAreas).toEqual([])
  })

  it('keeps lines inserted inside a saved print area after its original lines are removed', () => {
    const printArea = "'S'!$B$2:$C$3,'S'!$F$10:$G$11"
    const ops = [
      { kind: 'insert-rows', index: 2, count: 1 },
      { kind: 'remove-rows', index: 3, count: 1 },
      { kind: 'remove-rows', index: 1, count: 1 },
      { kind: 'insert-cols', index: 2, count: 1 },
      { kind: 'remove-cols', index: 3, count: 1 },
      { kind: 'remove-cols', index: 1, count: 1 },
    ] as const
    const setup = resolveEffectivePageSetup({}, null, { printArea }, ops)
    expect(setup.printAreas).toEqual(['B2:B2', 'E9:F10'])
    const workbook = '<workbook><definedNames>' +
      '<definedName name="_xlnm.Print_Area" localSheetId="0">' +
      printArea + '</definedName></definedNames></workbook>'
    expect(shiftDefinedNames(workbook, 'S', ops)).toContain("'S'!$B$2:$B$2,'S'!$E$9:$F$10")
  })

  it('clips print areas at the XLSX grid edge in preview and on save', () => {
    const printArea = "'S'!$XFC$1048575:$XFD$1048576,'S'!$XFD$1,'S'!$A$1048576,'S'!$A$1"
    const ops = [
      { kind: 'insert-rows', index: 1, count: 1 },
      { kind: 'insert-cols', index: 1, count: 1 },
    ] as const
    const setup = resolveEffectivePageSetup({}, null, { printArea }, ops)
    const workbook = '<workbook><definedNames>' +
      '<definedName name="_xlnm.Print_Area" localSheetId="0">' +
      printArea + '</definedName></definedNames></workbook>'
    const shifted = shiftDefinedNames(workbook, 'S', ops)
    expect(setup.printAreas).toEqual(['XFD1048576:XFD1048576', 'A1:A1'])
    expect(shifted).toContain(">'S'!$XFD$1048576:$XFD$1048576,'S'!$A$1</definedName>")
  })

  it('shifts the file title rows through structural edits', () => {
    const setup = resolveEffectivePageSetup({}, null, { printTitles: "'S'!$17:$17" }, [
      { kind: 'insert-rows', index: 0, count: 3 },
    ])
    expect(setup.printTitles).toBe('20:20')
  })

  it('keeps newly inserted title cells after deleting the original title rows and columns', () => {
    const ops = [
      { kind: 'insert-rows', index: 1, count: 1 },
      { kind: 'remove-rows', index: 2, count: 1 },
      { kind: 'remove-rows', index: 0, count: 1 },
      { kind: 'insert-cols', index: 1, count: 1 },
      { kind: 'remove-cols', index: 2, count: 1 },
      { kind: 'remove-cols', index: 0, count: 1 },
    ] as const
    const printTitles = "'S'!$1:$2,'S'!$A:$B"
    const setup = resolveEffectivePageSetup({}, null, { printTitles }, ops)
    expect(setup.printTitles).toBe('1:1')
    expect(setup.printTitleColumns).toBe('A:A')
    const workbook = '<workbook><definedNames>' +
      '<definedName name="_xlnm.Print_Titles" localSheetId="0">' +
      printTitles + '</definedName></definedNames></workbook>'
    expect(shiftDefinedNames(workbook, 'S', ops)).toContain("'S'!$1:$1,'S'!$A:$A")
  })

  it('restores saved titles once structural edits bring their span within the layout cap', () => {
    const setup = resolveEffectivePageSetup({}, null, { printTitles: "'S'!$1:$22,'S'!$A:$V" }, [
      { kind: 'remove-rows', index: 21, count: 1 },
      { kind: 'remove-cols', index: 21, count: 1 },
    ])
    expect(setup.printTitles).toBe('1:21')
    expect(setup.printTitleColumns).toBe('A:U')
  })

  it('keeps only saved print titles that survive an insertion at the grid edge', () => {
    const setup = resolveEffectivePageSetup(
      {}, null, { printTitles: "'S'!$1048575:$1048576,'S'!$XFD:$XFD" },
      [
        { kind: 'insert-rows', index: 0, count: 1 },
        { kind: 'insert-cols', index: 0, count: 1 },
      ],
    )
    expect(setup.printTitles).toBe('1048576:1048576')
    expect(setup.printTitleColumns).toBeNull()
  })

  it('keeps title rows through column edits and drops them when deleted', () => {
    const columnEdit = resolveEffectivePageSetup({}, null, { printTitles: "'S'!$1:$2" }, [
      { kind: 'remove-cols', index: 0, count: 3 },
    ])
    expect(columnEdit.printTitles).toBe('1:2')
    const deleted = resolveEffectivePageSetup({}, null, { printTitles: "'S'!$1:$2" }, [
      { kind: 'remove-rows', index: 0, count: 2 },
    ])
    expect(deleted.printTitles).toBeNull()
  })

  it('normalizes each session-set print area without remapping its screen coordinates', () => {
    const setup = resolveEffectivePageSetup({ printArea: 'B2:C3,A1' }, null, null, [
      { kind: 'insert-rows', index: 0, count: 5 },
    ])
    expect(setup.printAreas).toEqual(['B2:C3', 'A1:A1'])
  })

  it('prints a reversed print area instead of refusing the export', () => {
    const setup = resolveEffectivePageSetup({}, null, { printArea: "'S'!$B$4:$A$1" })
    expect(setup.printAreas).toEqual(['A1:B4'])
    const payload = buildSheetPrintPayload(fakeWorksheet(), setup, 'Book.pdf', 'S1')
    expect(payload.html).toContain('<table ')
    expect(payload.html).toContain('A1')
    expect(payload.html).toContain('B3')
  })

  it('gives each page table the colgroup-sum width (fixed layout needs a non-auto width)', () => {
    const worksheet: PrintWorksheet = {
      ...fakeWorksheet(),
      getLastColumn: () => 2,
      // 20px / 5px / 60px, like a narrow coloured column between text columns
      getColumnWidth: (column: number) => [20, 5, 60][column] ?? 100,
    }
    const payload = buildSheetPrintPayload(worksheet, payloadSetup({}), 'Book.pdf', 'S1')
    // 0.75pt per px: 15 + 3.75 + 45
    expect(payload.html).toContain('<table style="width:63.75pt">')
  })

  it('drops title rows stretched past the cap by inserts between them', () => {
    const setup = resolveEffectivePageSetup({}, null, { printTitles: "'S'!$1:$2" }, [
      { kind: 'insert-rows', index: 1, count: 25 },
    ])
    expect(setup.printTitles).toBeNull()
    // the export payload still builds instead of throwing on the span
    const payload = buildSheetPrintPayload(fakeWorksheet(), setup, 'Book.pdf', 'S1')
    expect(payload.html).toContain('<table ')
  })
})

describe('renderHeaderFooterSection', () => {
  const now = new Date(2026, 0, 2, 3, 4, 5)
  const fields = { page: 3, total: 7, date: now, fileName: 'Book', sheetName: 'S1' }

  it('resolves page codes for the page being rendered', () => {
    expect(renderHeaderFooterSection('Seite &P von &N', fields)).toBe('Seite 3 von 7')
  })

  it('renders formatted runs and applies font size to expanded fields', () => {
    const html = renderHeaderFooterSection(
      'Page &"Calibri,Bold Italic"&20&KAA4400&P&"Calibri,Regular" of &N',
      fields,
      undefined,
      0.5,
    )
    expect(html).toBe(
      'Page <span style="font-family:&quot;Calibri&quot;;font-size:10pt;color:#AA4400;' +
        'font-weight:bold;font-style:italic">3</span>' +
        '<span style="font-family:&quot;Calibri&quot;;font-size:10pt;color:#AA4400"> of 7</span>',
    )
  })

  it('resolves workbook theme colors, their tints and both theme font faces', () => {
    const html = renderHeaderFooterSection(
      '&"+" &K00+000Title&"-,Regular"&K04-050Body &P&K01+100!',
      fields,
      undefined,
      1,
      {
        colors: ['#FAF9F8', '#1D1D1D', '#DDDDDD', '#212121', '#808080'],
        fonts: { major: 'Cambria', minor: 'Arial' },
      },
    )
    expect(html).toBe(
      '<span style="font-family:&quot;Cambria&quot;"> </span>' +
        '<span style="font-family:&quot;Cambria&quot;;color:#FAF9F8">Title</span>' +
        '<span style="font-family:&quot;Arial&quot;;color:#404040">Body 3</span>' +
        '<span style="font-family:&quot;Arial&quot;;color:#FFFFFF">!</span>',
    )
  })

  it('uses the default theme palette when the workbook does not carry one', () => {
    expect(renderHeaderFooterSection('&K04+000Title', fields)).toBe(
      '<span style="color:#4472C4">Title</span>',
    )
  })

  it('applies style toggles without consuming escaped formatting codes', () => {
    const html = renderHeaderFooterSection('&BA&B &&B &U&S<&S&U &X2&X', fields)
    expect(html).toBe(
      '<span style="font-weight:bold">A</span> &amp;B ' +
        '<span style="text-decoration-line:underline line-through">&lt;</span> ' +
        '<sup>2</sup>',
    )
  })

  it('resolves static codes and escapes markup', () => {
    const html = renderHeaderFooterSection('&A <&F> && more', {
      ...fields,
      fileName: 'Bud<get',
      sheetName: 'Sh&eet',
    })
    expect(html).toBe('Sh&amp;eet &lt;Bud&lt;get&gt; &amp; more')
  })

  it('replaces &G with the section picture at its declared size', () => {
    const picture = { dataUrl: 'data:image/png;base64,AAAA', widthPt: 72, heightPt: 36 }
    expect(renderHeaderFooterSection('&G Logo', fields, picture)).toBe(
      '<img src="data:image/png;base64,AAAA" style="width:96px;height:48px"> Logo',
    )
  })

  it('prints nothing for &G when the slot has no picture', () => {
    expect(renderHeaderFooterSection('&GTitle', fields)).toBe('Title')
  })
})

describe('sectionPictures', () => {
  const picture = (name: string) => ({ dataUrl: `data:${name}`, widthPt: 1, heightPt: 1 })
  const pictures = new Map([
    ['LH', picture('LH')],
    ['RF', picture('RF')],
    ['CHFIRST', picture('CHFIRST')],
    ['LFEVEN', picture('LFEVEN')],
  ])

  it('maps the VML slots onto the sections of each variant', () => {
    expect(sectionPictures(pictures, 'header', 'odd')).toEqual({ left: picture('LH') })
    expect(sectionPictures(pictures, 'footer', 'odd')).toEqual({ right: picture('RF') })
    expect(sectionPictures(pictures, 'header', 'first')).toEqual({ center: picture('CHFIRST') })
    expect(sectionPictures(pictures, 'footer', 'first')).toEqual({})
    expect(sectionPictures(pictures, 'footer', 'even')).toEqual({ left: picture('LFEVEN') })
    expect(sectionPictures(pictures, 'header', 'even')).toEqual({})
  })
})

const usedGrid = [
  ['A1', 'B1'],
  ['A2', 'B2'],
  ['A3', 'B3'],
]

function fakeWorksheet(): PrintWorksheet {
  return {
    getLastRow: () => 2,
    getLastColumn: () => 1,
    getRowHeight: () => 20,
    getColumnWidth: () => 100,
    getMergedRanges: () => [],
    getRange: ((row: number, column: number, numRows?: number, numColumns?: number) => ({
      getDisplayValues: () =>
        usedGrid
          .slice(row, row + (numRows ?? 1))
          .map((cells) => cells.slice(column, column + (numColumns ?? 1))),
      getValues: () =>
        usedGrid
          .slice(row, row + (numRows ?? 1))
          .map((cells) => cells.slice(column, column + (numColumns ?? 1))),
      getCellStyleData: () => null,
    })) as PrintWorksheet['getRange'],
  }
}

function payloadSetup(overrides: Partial<EffectivePageSetup>): EffectivePageSetup {
  return {
    orientation: 'portrait',
    pageOrder: 'downThenOver',
    paperSize: 9,
    scale: 100,
    fitToWidth: 0,
    fitToHeight: 0,
    fitToPage: false,
    margins: { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 },
    printGridlines: false,
    printHeadings: false,
    blackAndWhite: false,
    draft: false,
    horizontalCentered: false,
    verticalCentered: false,
    printAreas: [],
    printTitles: null,
    printTitleColumns: null,
    header: null,
    footer: null,
    firstPage: null,
    evenPages: null,
    headerFooterScaleWithDoc: true,
    headerFooterPictures: [],
    ...overrides,
  }
}

/// `rows` rows of 20px (15pt) with a value in column A.
function tallWorksheet(rows: number): PrintWorksheet {
  return {
    getLastRow: () => rows - 1,
    getLastColumn: () => 0,
    getRowHeight: () => 20,
    getColumnWidth: () => 100,
    getMergedRanges: () => [],
    getRange: ((row: number, _column: number, numRows?: number) => ({
      getDisplayValues: () => Array.from({ length: numRows ?? 1 }, (_, i) => [`R${row + i}`]),
      getValues: () => Array.from({ length: numRows ?? 1 }, (_, i) => [`R${row + i}`]),
      getCellStyleData: () => null,
    })) as PrintWorksheet['getRange'],
  }
}

const A4 = { widthIn: 8.27, heightIn: 11.69 }

function layout(
  worksheet: PrintWorksheet,
  setup: EffectivePageSetup,
  pictures = new Map<string, { dataUrl: string; widthPt: number; heightPt: number }>(),
  visuals: PrintVisualSnapshot = { visuals: [], css: '' },
  options = {},
) {
  return layoutSheetPrint(worksheet, setup, 'Book', 'S1', pictures, visuals, {
    now: new Date(2026, 0, 2),
    ...options,
  })
}

describe('layoutSheetPrint', () => {
  it('renders supported external cell links and escapes their targets', () => {
    const targets = [
      ['https://example.test/report?x=1&y=2', 'file:///local.xlsx'],
      ['mailto:team@example.test', '#Sheet1!A1'],
    ]
    const printed = layout(fakeWorksheet(), payloadSetup({ printAreas: ['A1:B2'] }),
      undefined, undefined, { cellHyperlink: (row: number, column: number) => targets[row]?.[column] })
    const html = assemblePrintHtml([printed]).html

    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.test\/report\?x=1&amp;y=2"[^>]*>A1<\/a>/)
    expect(html).toMatch(/<a [^>]*href="mailto:team@example\.test"[^>]*>A2<\/a>/)
    expect(html).toContain('>B1</span>')
    expect(html).toContain('>B2</span>')
    expect(html.match(/<a /g)).toHaveLength(2)
  })

  it('keeps draft worksheet text and custom borders while skipping drawings and printed gridlines', () => {
    const worksheet = {
      ...fakeWorksheet(),
      getRange: () => ({
        getDisplayValues: () => [['Draft text']],
        getValues: () => [['Draft text']],
        getCellStyleData: () => ({
          cl: { rgb: '#FF0000' },
          bg: { rgb: '#FFFF00' },
          bd: { b: { s: 1, cl: { rgb: '#00FF00' } } },
        }),
      }),
    } as PrintWorksheet
    const setup = resolveEffectivePageSetup({}, {
      draft: true,
      printGridlines: true,
      oddHeader: '&L&G&CReport',
    }, null)
    const pictures = new Map([['LH', { dataUrl: 'data:image/png;base64,AAAA', widthPt: 10, heightPt: 10 }]])
    const drawings: PrintVisualSnapshot = {
      visuals: [{
        id: 'far-picture', fromRow: 40, fromColumn: 20, toRow: 45, toColumn: 25,
        offsetXPx: 0, offsetYPx: 0, widthPx: 200, heightPx: 100,
        html: '<img alt="Far picture">',
      }],
      css: '',
    }
    const printed = layout(worksheet, setup, pictures, drawings)
    const html = assemblePrintHtml([printed]).html
    expect(printed.pages).toHaveLength(1)
    expect(printed.pages[0]?.body).toContain('Draft text')
    expect(printed.pages[0]?.body).toContain('box-shadow:inset 0 -0.75pt 0 #000000')
    expect(printed.pages[0]?.body).not.toContain('#c0c0c0')
    expect(printed.pages[0]?.body).not.toContain('background:')
    expect(html).toContain('Report')
    expect(html).not.toContain('<img ')
  })

  it('prints black-and-white cells without colored fills and keeps color on other sheets', () => {
    const worksheet = {
      ...fakeWorksheet(),
      getRange: () => ({
        getDisplayValues: () => [['Styled']],
        getValues: () => [['Styled']],
        getCellStyleData: () => ({
          cl: { rgb: '#FF0000' },
          bg: { rgb: '#FFFF00' },
          bd: { b: { s: 1, cl: { rgb: '#00FF00' } } },
        }),
      }),
    } as PrintWorksheet
    const blackAndWhite = layout(worksheet, resolveEffectivePageSetup({}, { blackAndWhite: true }, null))
    const color = layout(worksheet, resolveEffectivePageSetup({}, { blackAndWhite: false }, null))
    const monoBody = blackAndWhite.pages[0]?.body
    expect(monoBody).toContain('color:#000000')
    expect(monoBody).toContain('box-shadow:inset 0 -0.75pt 0 #000000')
    expect(monoBody).not.toContain('background:')
    expect(color.pages[0]?.body).toContain('color:#FF0000;background:#FFFF00')
    expect(color.pages[0]?.body).toContain('#00FF00')
    const html = assemblePrintHtml([blackAndWhite, color]).html
    expect(html.match(/class="page p0 page-monochrome"/g)).toHaveLength(1)
    expect(html).toContain('class="page p0"')
  })

  it('fits a standalone chart to a single page while keeping the saved paper and footer', () => {
    const setup = resolveEffectivePageSetup({}, {
      orientation: 'landscape',
      paperSize: 9,
      scale: 100,
      blackAndWhite: true,
      draft: true,
      firstPageNumber: 8,
      oddFooter: '&RPage &P of &N',
    }, null)
    const chart = {
      id: 'chart-sheet-drawing',
      fromRow: 0, fromColumn: 0, toRow: 0, toColumn: 0,
      offsetXPx: 10, offsetYPx: 20, widthPx: 1_200, heightPx: 600,
      html: '<figure>Quarterly chart</figure>',
    }
    const document = layout(fakeWorksheet(), setup, new Map(), { visuals: [chart], css: '' }, {
      chartSheet: true,
    })
    expect(document.pages).toHaveLength(1)
    expect(document.scale).toBeCloseTo(10.29 * 96 / 1_200, 4)
    const html = assemblePrintHtml([document]).html
    expect(html).toContain('width:11.69in;height:8.27in')
    expect(html).toContain('left:0pt;top:0pt;width:900pt;height:450pt')
    expect(html).toContain('Quarterly chart')
    expect(html).toContain('class="page p0 page-monochrome"')
    expect(html).toContain('.page-monochrome .pv')
    expect(html).toContain('Page 8 of 1')
    expect(html).not.toContain('<table ')
  })

  it('renders styles from saved headers and pending footer edits', () => {
    const setup = resolveEffectivePageSetup(
      { footer: { right: '&IPages &N&I' } },
      { oddHeader: '&C&BReport&B', scale: 75 },
      null,
    )
    const html = assemblePrintHtml([layout(fakeWorksheet(), setup)]).html
    expect(html).toContain('<span style="font-weight:bold">Report</span>')
    expect(html).toContain('<span style="font-style:italic">Pages 1</span>')
  })

  it.each([
    { horizontalCentered: true, verticalCentered: false, left: 3.86, top: 0.5 },
    { horizontalCentered: false, verticalCentered: true, left: 1, top: 5.19 },
    { horizontalCentered: true, verticalCentered: true, left: 3.86, top: 5.19 },
  ])('centers scaled worksheet content on the enabled axes ($left, $top)', ({
    horizontalCentered, verticalCentered, left, top,
  }) => {
    const setup = resolveEffectivePageSetup({}, {
      scale: 50,
      horizontalCentered,
      verticalCentered,
      margins: { left: 1, right: 0.5, top: 0.5, bottom: 1.5, header: 0.3, footer: 0.3 },
      oddHeader: '&CReport',
    }, null)
    const html = assemblePrintHtml([layout(fakeWorksheet(), setup)]).html
    expect(html).toContain(`class="content" style="left:${left}in;top:${top}in;`)
    expect(html).toContain('class="hf" style="left:1in;right:0.5in;top:0.3in;')
  })

  it('keeps oversized rows at the printable margin while centering the other axis', () => {
    const worksheet = { ...fakeWorksheet(), getRowHeight: () => 1_200 }
    const setup = resolveEffectivePageSetup({}, {
      horizontalCentered: true,
      verticalCentered: true,
    }, null)
    const html = assemblePrintHtml([layout(worksheet, setup)]).html
    expect(html.match(/class="content" style="left:3.09in;top:0.75in;/g)).toHaveLength(3)
  })

  it('prints worksheet pages in the order saved in the file', () => {
    const options = { breaks: { rowBreaks: [1], colBreaks: [1] } }
    const starts = (pageOrder?: 'downThenOver' | 'overThenDown') =>
      layout(
        fakeWorksheet(),
        resolveEffectivePageSetup({}, pageOrder === undefined ? null : { pageOrder }, null),
        undefined,
        undefined,
        options,
      ).pages.map(({ page }) => [page.rowStart, page.colStart])

    expect(starts('overThenDown')).toEqual([[0, 0], [0, 1], [1, 0], [1, 1]])
    expect(starts('downThenOver')).toEqual([[0, 0], [1, 0], [0, 1], [1, 1]])
    expect(starts()).toEqual(starts('downThenOver'))
  })

  it('maps common OOXML paper sizes instead of falling back to A4', () => {
    expect(layout(fakeWorksheet(), payloadSetup({ paperSize: 12 })).paper.pageSize).toEqual({
      width: 9.84,
      height: 13.9,
    })
    expect(layout(fakeWorksheet(), payloadSetup({ paperSize: 13 })).paper.pageSize).toEqual({
      width: 7.17,
      height: 10.12,
    })
    expect(layout(fakeWorksheet(), payloadSetup({ paperSize: 14 })).paper.pageSize).toEqual({
      width: 8.5,
      height: 13,
    })
    expect(layout(fakeWorksheet(), payloadSetup({ paperSize: 6 })).paper.pageSize).toEqual({
      width: 5.5,
      height: 8.5,
    })
    const landscape = layout(fakeWorksheet(), payloadSetup({ orientation: 'landscape' })).paper
    expect(landscape.widthIn).toBe(A4.heightIn)
    expect(landscape.heightIn).toBe(A4.widthIn)
  })

  it('crops the layout to the print area', () => {
    const html = assemblePrintHtml([
      layout(fakeWorksheet(), payloadSetup({ printAreas: ['A1:A2'] })),
    ]).html
    expect(html).toContain('A1')
    expect(html).toContain('A2')
    expect(html).not.toContain('B1')
    expect(html).not.toContain('A3')
  })

  it('clips whole-axis print areas to used cells and paginates each area separately', () => {
    const { pages } = layout(fakeWorksheet(), payloadSetup({ printAreas: ['B:XFD', '3:1048576', 'A2:A2'] }))
    expect(pages.map(({ page }) => [page.rowStart, page.rowEnd, page.colStart, page.colEnd]))
      .toEqual([[0, 2, 1, 1], [2, 2, 0, 1], [1, 1, 0, 0]])
    expect(pages[0]?.body).toContain('B1')
    expect(pages[1]?.body).toContain('A3')
    expect(pages[2]?.body).toContain('A2')
    expect(pages.every(({ body }) => !body.includes('>A1<'))).toBe(true)
  })

  it('keeps an empty whole-column area outside the data from printing unrelated cells', () => {
    const { pages } = layout(fakeWorksheet(), payloadSetup({ printAreas: ['F:F'] }))
    expect(pages).toHaveLength(1)
    expect(pages[0]?.page).toMatchObject({ rowStart: 0, rowEnd: 2, colStart: 5, colEnd: 5 })
    expect(pages[0]?.body).not.toContain('>A1<')
  })

  it('prints a selection instead of the print area', () => {
    const html = assemblePrintHtml([
      layout(fakeWorksheet(), payloadSetup({ printAreas: ['A1:A2'] }), new Map(), undefined, {
        selectionAreas: ['B2:B3'],
      }),
    ]).html
    expect(html).toContain('B2')
    expect(html).toContain('B3')
    expect(html).not.toContain('A1')
  })

  it('keeps the center-across text centered on its full span across column pages', () => {
    const base = fakeWorksheet()
    const worksheet: PrintWorksheet = {
      ...base,
      getLastColumn: () => 3,
      getSheet: () => ({
        getRowVisible: () => true,
        getColVisible: () => true,
        getCellMatrix: () => ({
          getRow: () => ({ 0: { custom: { centerAcrossEnd: 2 } } }),
        }),
      }),
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getDisplayValues: () => [['Centered heading', '', '', 'Adjacent'].slice(column, column + columns)],
        getCellStyleData: () => column === 0 ? { ht: 2, fs: 8 } : null,
      }),
    }
    const setup = payloadSetup({ printAreas: ['A1:D1'] })
    const document = layout(worksheet, setup, new Map(), undefined, {
      breaks: { rowBreaks: [], colBreaks: [1] },
    })
    expect(document.pages).toHaveLength(2)
    for (const { body } of document.pages) {
      expect(body.match(/Centered heading/g)).toHaveLength(1)
      expect(body).toContain('class="center-across-text"')
      expect(body).toContain('width:225pt')
      expect(body).not.toContain('colspan=')
    }
    expect(document.pages[1]?.body).toContain('left:-75pt;width:225pt')
    expect(document.pages[1]?.body).toContain('<span>Adjacent</span>')

    const cropped = layout(worksheet, { ...setup, printAreas: ['B1:C1'] })
    expect(cropped.pages[0]?.body).toContain('left:-75pt;width:225pt')
    expect(cropped.pages[0]?.body).toContain('Centered heading')
  })

  it('mirrors the worksheet grid and drawing positions for right-to-left printing', () => {
    const setup = payloadSetup({
      printAreas: ['B1:B2'],
      printTitleColumns: 'A:A',
      printHeadings: true,
      printGridlines: true,
      header: { left: 'Left header', right: 'Right header' },
    })
    const visuals = {
      visuals: [{
        id: 'logo', fromRow: 0, fromColumn: 0, toRow: 0, toColumn: 0,
        offsetXPx: 10, offsetYPx: 0, widthPx: 30, heightPx: 12,
        html: '<img alt="Title logo">',
      }],
      css: '',
    }
    const document = layout(fakeWorksheet(), setup, new Map(), visuals, { rightToLeft: true })
    const { body, offsetLeftIn } = document.pages[0]!
    expect(body).toContain('<table dir="rtl" style="width:174pt">')
    expect(body).toContain('class="pv" style="left:120pt;top:0pt;width:22.5pt;')
    expect(body).toContain('inset 0.75pt 0 0 #c0c0c0')
    expect(offsetLeftIn).toBeCloseTo(6.87 - 174 / 72)
    const html = assemblePrintHtml([document]).html
    expect(html).toContain('<span>Left header</span>')
    expect(html).toContain('<span style="text-align:right">Right header</span>')
  })

  it('emits one page per print area', () => {
    const document = layout(fakeWorksheet(), payloadSetup({ printAreas: ['A1:A1', 'B2:B2'] }))
    expect(document.pages).toHaveLength(2)
    const html = assemblePrintHtml([document]).html
    expect(html.match(/<div class="page /g)).toHaveLength(2)
  })

  it('prints cells once when the saved print area is entirely covered by titles', () => {
    const setup = resolveEffectivePageSetup({}, null, {
      printArea: "'S'!$A$1:$A$2",
      printTitles: "'S'!$1:$2,'S'!$A:$A",
    })
    const document = layout(fakeWorksheet(), setup)
    expect(document.pages).toHaveLength(1)
    const body = document.pages[0]?.body ?? ''
    expect(body.match(/<span>A[12]<\/span>/g)).toEqual(['<span>A1</span>', '<span>A2</span>'])
    expect(body).not.toContain('<span>B1</span>')
  })

  it('paginates wide sheets across columns and honours manual breaks', () => {
    // 20 columns of 100px = 1500pt on a ~495pt wide A4 portrait page.
    const wide: PrintWorksheet = {
      ...fakeWorksheet(),
      getLastColumn: () => 19,
      getLastRow: () => 9,
    }
    const plain = layout(wide, payloadSetup({}))
    expect(plain.pages.length).toBeGreaterThan(1)
    expect(plain.pages.every((page) => page.page.colEnd - page.page.colStart < 7)).toBe(true)
    const broken = layout(wide, payloadSetup({}), new Map(), undefined, {
      breaks: { rowBreaks: [5], colBreaks: [] },
    })
    expect(broken.pages.length).toBe(plain.pages.length * 2)
    expect(broken.pages[0]?.page.rowEnd).toBe(4)
    expect(broken.pages[1]?.page.rowStart).toBe(5)
  })

  it('repeats title rows and columns on every page and skips hidden rows', () => {
    const grid = Array.from({ length: 30 }, (_, r) =>
      Array.from({ length: 3 }, (_, c) => `R${r + 1}C${c + 1}`),
    )
    const worksheet: PrintWorksheet = {
      getLastRow: () => 29,
      getLastColumn: () => 2,
      getRowHeight: () => 400,
      getColumnWidth: () => 100,
      getSheet: () => ({ getRowVisible: (row) => row !== 2, getColVisible: () => true }),
      getMergedRanges: () => [],
      getRange: ((row: number, column: number, numRows?: number, numColumns?: number) => ({
        getDisplayValues: () =>
          grid
            .slice(row, row + (numRows ?? 1))
            .map((cells) => cells.slice(column, column + (numColumns ?? 1))),
        getValues: () => [],
        getCellStyleData: () => null,
      })) as PrintWorksheet['getRange'],
    }
    const document = layout(
      worksheet,
      payloadSetup({ printTitles: '1:1', printTitleColumns: 'A:A', printHeadings: true }),
    )
    // 300pt rows on a 733pt page: two body rows per page.
    expect(document.pages.length).toBeGreaterThan(10)
    const html = assemblePrintHtml([document]).html
    expect(html.match(/R1C2/g)?.length).toBe(document.pages.length)
    expect(html.match(/R1C1/g)?.length).toBe(document.pages.length)
    expect(html.match(/R5C1/g)?.length).toBe(1)
    expect(html).not.toContain('R3C2')
    expect(html).toContain('<th class="hd hd-top">B</th>')
  })

  it('gives every shared edge one owner when gridlines and custom borders meet', () => {
    const worksheet: PrintWorksheet = {
      ...fakeWorksheet(),
      getRange: ((row: number, column: number, numRows?: number, numColumns?: number) => ({
        getDisplayValues: () =>
          usedGrid
            .slice(row, row + (numRows ?? 1))
            .map((cells) => cells.slice(column, column + (numColumns ?? 1))),
        getValues: () => [],
        getCellStyleData: () =>
          row === 1 && column === 0 ? { bd: { t: { s: 1, cl: { rgb: '#ff0000' } } } } : null,
      })) as PrintWorksheet['getRange'],
    }
    const html = assemblePrintHtml([
      layout(worksheet, payloadSetup({ printGridlines: true, printHeadings: true })),
    ]).html
    const cells = [...html.matchAll(/<td style="([^"]*)">/g)].map((match) => match[1] ?? '')
    // A1: no bottom gridline (A2 owns that edge), no top/left (heading strip owns them)
    expect(cells[0]).toContain('inset -0.75pt 0 0 #c0c0c0')
    expect(cells[0]).not.toContain('inset 0 -0.75pt')
    expect(cells[0]).not.toContain('inset 0 0.75pt')
    expect(cells[0]).not.toContain('inset 0.75pt 0')
    // A2 paints its red top and the shared bottom/right gridlines
    expect(cells[2]).toContain('inset 0 0.75pt 0 #ff0000')
    expect(cells[2]).toContain('inset 0 -0.75pt 0 #c0c0c0')
    // the heading strip owns the outer frame: top on the letter row, left on the number column
    expect(html).toContain('<th class="hd hd-top hd-left"></th>')
    expect(html).toContain('<th class="hd hd-top">A</th>')
    expect(html).toContain('<th class="hd hd-left">1</th>')
  })

  it('spans merged cells inside repeated title rows', () => {
    const worksheet: PrintWorksheet = {
      ...tallWorksheet(40),
      getLastColumn: () => 2,
      getMergedRanges: () => [
        { getRow: () => 0, getColumn: () => 0, getWidth: () => 3, getHeight: () => 1 },
      ],
    }
    const html = assemblePrintHtml([layout(worksheet, payloadSetup({ printTitles: '1:1' }))]).html
    expect(html).toContain('<thead><tr style="height:15pt"><td rowspan="1" colspan="3"')
    // the title row merge also spans when the print area starts below it
    const cropped = assemblePrintHtml([
      layout(worksheet, payloadSetup({ printTitles: '1:1', printAreas: ['A5:C10'] })),
    ]).html
    expect(cropped).toContain('<thead><tr style="height:15pt"><td rowspan="1" colspan="3"')
  })

  it('prints patterned borders over the cell fill without painting a shared edge twice', () => {
    const base = fakeWorksheet()
    const worksheet: PrintWorksheet = {
      ...base,
      getRange: ((row: number, column: number, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getCellStyleData: () => column === 0 ? {
          bg: { rgb: '#fff0b0' },
          bd: {
            t: { s: BorderStyleTypes.DOTTED, cl: { rgb: '#ff0000' } },
            b: { s: BorderStyleTypes.DOUBLE, cl: { rgb: '#208040' } },
            r: { s: BorderStyleTypes.MEDIUM_DASH_DOT, cl: { rgb: '#0000ff' } },
          },
        } : { bd: { l: { s: BorderStyleTypes.DASHED, cl: { rgb: '#ff00ff' } } } },
      })) as PrintWorksheet['getRange'],
    }
    const setup = payloadSetup({ printAreas: ['A1:B1'], printGridlines: true })
    const body = layout(worksheet, setup).pages[0]?.body ?? ''
    expect(body).toContain('repeating-linear-gradient(to right,#ff0000')
    expect(body).toContain('linear-gradient(to bottom,#208040')
    expect(body).toContain('repeating-linear-gradient(to bottom,#0000ff')
    expect(body).toContain('right / 1.5pt 100% no-repeat #fff0b0')
    expect(body).not.toContain('#ff00ff')

    const monochrome = layout(worksheet, { ...setup, blackAndWhite: true }).pages[0]?.body ?? ''
    expect(monochrome).toContain('repeating-linear-gradient(to right,#000000')
    expect(monochrome).not.toMatch(/#ff0000|#208040|#0000ff|#fff0b0/)
  })

  it('spans diagonal borders across a printed merge and mirrors their direction', () => {
    const base = fakeWorksheet()
    const worksheet: PrintWorksheet = {
      ...base,
      getMergedRanges: () => [
        { getRow: () => 0, getColumn: () => 0, getWidth: () => 2, getHeight: () => 2 },
      ],
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getCellStyleData: () => ({
          bd: {
            tl_br: { s: BorderStyleTypes.DOTTED, cl: { rgb: '#ff0000' } },
            bl_tr: { s: BorderStyleTypes.DOUBLE, cl: { rgb: '#208040' } },
          },
        }),
      }),
    }
    const setup = payloadSetup({ printAreas: ['A1:B2'] })
    const body = layout(worksheet, setup).pages[0]?.body ?? ''
    expect(body.match(/class="cell-diagonal"/g)).toHaveLength(2)
    expect(body).toContain('top:0pt;width:152.97pt;height:0.75pt;transform:translateY(-50%) rotate(0.1974rad);background:repeating-linear-gradient(to right,#ff0000')
    expect(body).toContain('top:30pt;width:152.97pt;height:2.25pt;transform:translateY(-50%) rotate(-0.1974rad);background:linear-gradient(to bottom,#208040')

    const rtl = layout(worksheet, setup, new Map(), undefined, { rightToLeft: true })
    expect(rtl.pages[0]?.body).toContain('rotate(-0.1974rad);background:repeating-linear-gradient(to right,#ff0000')
    const monochrome = layout(worksheet, { ...setup, blackAndWhite: true }).pages[0]?.body ?? ''
    expect(monochrome).toContain('linear-gradient(to bottom,#000000')
    expect(monochrome).not.toMatch(/#ff0000|#208040/)
  })

  it('prints rotated and stacked text with the saved alignment', () => {
    const base = fakeWorksheet()
    const worksheet: PrintWorksheet = {
      ...base,
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getCellStyleData: () => {
          if (row === 0 && column === 0) return { tr: { a: 45 }, ht: 3, vt: 2 }
          if (row === 0 && column === 1) return { tr: { a: -90 }, ht: 2, vt: 1, tb: 3 }
          if (row === 1 && column === 0) return { tr: { a: 0, v: 1 } }
          return null
        },
      }),
    }
    const document = layout(worksheet, payloadSetup({ printAreas: ['A1:B2'] }))
    const body = document.pages[0]?.body ?? ''
    expect(body).toContain('left:calc(100% - 2pt);top:50%;')
    expect(body).toContain('rotate(-45deg)')
    expect(body).toContain('left:50%;top:0%;')
    expect(body).toContain('rotate(90deg)')
    expect(body).toContain('max-width:15pt')
    expect(body).toContain('writing-mode:vertical-lr;text-orientation:upright')
    expect(body).toContain('<span>B2</span>')
    expect(body.match(/class="oriented-text"/g)).toHaveLength(3)
  })

  it('keeps spreadsheet text padding in printed horizontal and rotated cells', () => {
    const base = fakeWorksheet()
    const worksheet: PrintWorksheet = {
      ...base,
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getCellStyleData: () => column === 0
          ? { pd: { l: 8 }, fs: 6 }
          : { pd: { r: 16 }, ht: 3, tr: { a: 45 } },
      }),
    }
    const document = layout(worksheet, payloadSetup({ printAreas: ['A1:B1'] }))
    const body = document.pages[0]?.body ?? ''
    expect(body).toContain('font-size:6pt;text-align:left')
    expect(body).toContain('align-items:flex-end;padding-left:8pt')
    expect(body).toContain('align-items:flex-end;padding-right:14pt')
    expect(body).toContain('left:calc(100% - 14pt);top:100%;')
    expect(body).toContain('rotate(-45deg)')
  })

  it('prints rich-text runs, escapes the text, and keeps run styling in monochrome', () => {
    const base = fakeWorksheet()
    const text = 'Bold <&>\rTail\r\r\n'
    const worksheet: PrintWorksheet = {
      ...base,
      getSheet: () => ({
        getRowVisible: () => true,
        getColVisible: () => true,
        getCellMatrix: () => ({
          getRow: () => ({ 0: { p: { body: { dataStream: text, textRuns: [
            { st: 0, ed: 4, ts: { bl: 1, ul: { s: 1 }, cl: { rgb: '#ff0000' }, fs: 14 } },
            { st: 4, ed: 8, ts: { it: 1, va: 3, ff: 'Georgia' } },
          ] } } } }),
        }),
      }),
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getDisplayValues: () => [[text]],
        getCellStyleData: () => ({ bl: 1, ul: { s: 1 }, tb: 3 }),
      }),
    }
    const setup = payloadSetup({ printAreas: ['A1:A1'] })
    const body = layout(worksheet, setup).pages[0]?.body ?? ''
    expect(body).toContain('font-weight:700;font-style:normal;text-decoration:underline;font-size:14pt;color:#ff0000">Bold</span>')
    expect(body).toContain('font-weight:400;font-style:italic;')
    expect(body).toContain("font-family:'Georgia'")
    expect(body).toContain('vertical-align:super"> &lt;&amp;&gt;</span>')
    expect(body).toContain('\nTail\n</span>')
    expect(body).not.toMatch(/<td style="[^"]*text-decoration:underline/)

    const mono = layout(worksheet, { ...setup, blackAndWhite: true }).pages[0]?.body ?? ''
    expect(mono).toContain('font-size:14pt;color:#000000">Bold</span>')
    expect(mono).not.toContain('#ff0000')
  })

  it('prints evaluated conditional data bars and icon sets with their show-value rules', () => {
    const base = fakeWorksheet()
    const icon = 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E'
    const worksheet: PrintWorksheet = {
      ...base,
      getSheet: () => ({
        getRowVisible: () => true,
        getColVisible: () => true,
        getCell: (_, column) => column === 0
          ? { dataBar: { startPoint: 40, value: -50, color: '#cc0000', isGradient: true, isShowValue: false } }
          : { iconSet: { iconType: '3Arrows', iconId: '1', isShowValue: true } },
      }),
      getRange: (row, column, rows = 1, columns = 1) => ({
        ...base.getRange(row, column, rows, columns),
        getDisplayValues: () => [['-15', '22'].slice(column, column + columns)],
        getValues: () => [[-15, 22].slice(column, column + columns)],
        getCellStyleData: () => null,
      }),
    }
    const setup = payloadSetup({ printAreas: ['A1:B1'] })
    const options = { conditionalIcons: { '3Arrows': ['', icon] } }
    const body = layout(worksheet, setup, new Map(), undefined, options).pages[0]?.body ?? ''
    expect(body).toContain('class="cell-data-bar"')
    expect(body).toContain('left:15.9pt;width:14.4pt;background:linear-gradient(to left,#cc0000,#ffffff)')
    expect(body).not.toContain('>-15<')
    expect(body).toContain(`class="cell-condition-icon" src="${icon}"`)
    expect(body).toContain('padding-left:14.75pt')
    expect(body).toContain('>22<')

    const rtl = layout(worksheet, setup, new Map(), undefined, { ...options, rightToLeft: true })
    expect(rtl.pages[0]?.body).toContain('left:44.7pt;width:14.4pt;background:linear-gradient(to right,#cc0000,#ffffff)')
    expect(rtl.pages[0]?.body).toContain('padding-right:14.75pt')
  })

  it('preserves value alignment for titles outside the saved print area', () => {
    const values = [[0.25, '005'], [true, 12], [34, 99]]
    const display = [['25%', '005'], ['TRUE', '12'], ['34', '99']]
    const worksheet: PrintWorksheet = {
      ...fakeWorksheet(),
      getRange: (row, column, rows = 1, columns = 1) => ({
        getDisplayValues: () =>
          display.slice(row, row + rows).map((cells) => cells.slice(column, column + columns)),
        getValues: () =>
          values.slice(row, row + rows).map((cells) => cells.slice(column, column + columns)),
        getCellStyleData: () => row === 2 && column === 0 ? { ht: 1 } : null,
      }),
    }
    const setup = resolveEffectivePageSetup({}, null, {
      printArea: "'S'!$B$2:$B$3",
      printTitles: "'S'!$1:$1,'S'!$A:$A",
    })
    const document = layout(worksheet, setup, new Map(), undefined, {
      breaks: { rowBreaks: [2], colBreaks: [] },
    })
    expect(document.pages).toHaveLength(2)
    const alignment = document.pages.map(({ body }) =>
      Object.fromEntries([...body.matchAll(
        /<td style="text-align:(right|left|center);[^"]*"><div class="c"[^>]*><span>([^<]*)<\/span>/g,
      )].map(([, align, text]) => [text, align])),
    )
    expect(alignment).toEqual([
      { '25%': 'right', '005': 'left', TRUE: 'center', '12': 'right' },
      { '25%': 'right', '005': 'left', '34': 'left', '99': 'right' },
    ])
  })

  it('places floating visuals at their anchor and widens the used range to cover them', () => {
    const visual = {
      id: 'v1',
      fromRow: 1,
      fromColumn: 1,
      toRow: 6,
      toColumn: 4,
      offsetXPx: 10,
      offsetYPx: 4,
      widthPx: 400,
      heightPx: 200,
      html: '<div class="xlsx-print-visual">chart</div>',
    }
    const outside = { ...visual, id: 'v2', fromRow: 40, fromColumn: 30, toRow: 41, toColumn: 31 }
    const html = assemblePrintHtml([
      layout(fakeWorksheet(), payloadSetup({ printAreas: ['A1:B3'] }), new Map(), {
        visuals: [visual, outside],
        css: '.xlsx-chart { color: black; }',
      }),
    ]).html
    // column B starts after one 100px (75pt) column; row 2 after one 20px (15pt) row
    expect(html).toContain(
      '<div class="pv" style="left:82.5pt;top:18pt;width:300pt;height:150pt"><div style="width:400px;height:200px"><div class="xlsx-print-visual">chart</div></div></div>',
    )
    expect(html.match(/class="pv"/g)).toHaveLength(1)
    expect(html).toContain('<style>.xlsx-chart { color: black; }</style>')

    const widened = assemblePrintHtml([
      layout(fakeWorksheet(), payloadSetup({}), new Map(), { visuals: [visual], css: '' }),
    ]).html
    // A:B of data, but the chart's right edge reaches column F (index 5).
    expect(widened.match(/<col /g)).toHaveLength(6)
    expect(widened).not.toContain('<style></style>')
  })

  it('repeats a drawing in the intersection of title rows and columns on each page', () => {
    const document = layout(
      fakeWorksheet(),
      payloadSetup({
        printAreas: ['B2:B3'],
        printTitles: '1:1',
        printTitleColumns: 'A:A',
        printHeadings: true,
      }),
      new Map(),
      {
        visuals: [{
          id: 'logo', fromRow: 0, fromColumn: 0, toRow: 0, toColumn: 0,
          offsetXPx: 4, offsetYPx: 4, widthPx: 24, heightPx: 12,
          html: '<img alt="Title logo">',
        }],
        css: '',
      },
      { breaks: { rowBreaks: [2], colBreaks: [] } },
    )
    expect(document.pages).toHaveLength(2)
    for (const { body } of document.pages) {
      expect(body.match(/alt="Title logo"/g)).toHaveLength(1)
      expect(body).toContain('class="ov" style="left:24pt;top:14pt;')
      expect(body).toContain('class="pv" style="left:3pt;top:3pt;')
    }
  })

  it('clips drawing fragments where repeated titles and the body skip source rows', () => {
    const document = layout(
      fakeWorksheet(),
      payloadSetup({ printAreas: ['A3:A3'], printTitles: '1:1' }),
      new Map(),
      {
        visuals: [{
          id: 'tall-logo', fromRow: 0, fromColumn: 0, toRow: 2, toColumn: 0,
          offsetXPx: 0, offsetYPx: 0, widthPx: 25, heightPx: 60,
          html: '<img alt="Tall logo">',
        }],
        css: '',
      },
    )
    const body = document.pages[0]?.body ?? ''
    expect(body).toContain('class="ov" style="left:0pt;top:0pt;width:75pt;height:15pt"')
    expect(body).toContain('class="ov" style="left:0pt;top:15pt;width:75pt;height:15pt"')
    expect(body).toContain('class="pv" style="left:0pt;top:-30pt;width:18.75pt;height:45pt"')
  })

  it('reserves room for the full size of a one-cell drawing beyond the loaded grid', () => {
    const base = fakeWorksheet()
    const worksheet = {
      ...base,
      getMaxRows: () => 3,
      getMaxColumns: () => 2,
      getRange: ((row: number, column: number, rows = 1, columns = 1) => {
        if (row + rows > 3 || column + columns > 2) throw new Error('Range is out of bounds')
        return base.getRange(row, column, rows, columns)
      }) as PrintWorksheet['getRange'],
    }
    const drawing = {
      id: 'image',
      fromRow: 1, fromColumn: 1, toRow: 1, toColumn: 1,
      offsetXPx: 10, offsetYPx: 5, widthPx: 200, heightPx: 65,
      html: '<img alt="Logo">',
    }
    const visuals = { visuals: [drawing], css: '' }
    const whole = layout(worksheet, payloadSetup({}), new Map(), visuals)
    expect(whole.pages[0]?.page).toMatchObject({ rowEnd: 4, colEnd: 3 })
    expect(whole.pages[0]?.body).toContain('class="ov" style="left:0pt;top:0pt;width:300pt;height:75pt"')
    expect(whole.pages[0]?.body).toContain('style="left:82.5pt;top:18.75pt;width:150pt;height:48.75pt"')
    expect(whole.pages[0]?.body).toContain('B3')

    const column = layout(worksheet, payloadSetup({ printAreas: ['B:B'] }), new Map(), visuals)
    expect(column.pages[0]?.page).toMatchObject({ rowEnd: 4, colStart: 1, colEnd: 1 })
    expect(column.pages[0]?.body).toContain('<img alt="Logo">')

    const gridSetup = payloadSetup({ printGridlines: true })
    const withGridlines = layout(worksheet, gridSetup, new Map(), visuals)
    const styles = [...(withGridlines.pages[0]?.body ?? '').matchAll(/<td style="([^"]*)">/g)]
    const griddedCells = styles.flatMap(([_, style], index) =>
      style?.includes('#c0c0c0') ? [index] : [],
    )
    expect(griddedCells).toEqual([0, 1, 4, 5, 8, 9])
    expect(styles[9]?.[1]).toContain('inset 0 -0.75pt 0 #c0c0c0,inset -0.75pt 0 0 #c0c0c0')

    const printAreaSetup = { ...gridSetup, printAreas: ['A1:D5'] }
    const printArea = layout(worksheet, printAreaSetup, new Map(), visuals)
    const selection = layout(worksheet, gridSetup, new Map(), visuals, { selectionAreas: ['A1:D5'] })
    for (const document of [printArea, selection]) {
      expect(document.pages[0]?.body.match(/box-shadow:/g)).toHaveLength(20)
    }

    const paged = layout(worksheet, payloadSetup({}), new Map(), visuals, {
      breaks: { rowBreaks: [], colBreaks: [2] },
    })
    expect(paged.pages).toHaveLength(2)
    expect(paged.pages[1]?.body).toContain('style="left:-67.5pt;top:18.75pt;width:150pt;height:48.75pt"')

    const cropped = layout(worksheet, payloadSetup({ printAreas: ['A1:B3'] }), new Map(), visuals)
    expect(cropped.pages[0]?.page).toMatchObject({ rowEnd: 2, colEnd: 1 })
    expect(cropped.pages[0]?.body).toContain('class="ov" style="left:0pt;top:0pt;width:150pt;height:45pt"')
  })

  it('carries the page geometry and renders the header/footer inside the page', () => {
    const document = layout(
      fakeWorksheet(),
      payloadSetup({
        orientation: 'landscape',
        paperSize: 1,
        scale: 65,
        margins: { left: 0.98, right: 0.98, top: 0.98, bottom: 0.79, header: 0, footer: 0.51 },
        footer: { center: 'Seite &P von &N' },
      }),
    )
    expect(document.paper.landscape).toBe(true)
    expect(document.paper.pageSize).toBe('Letter')
    expect(document.scale).toBeCloseTo(0.65, 5)
    const html = assemblePrintHtml([document]).html
    expect(html).toContain('style="width:11in;height:8.5in"')
    expect(html).toContain('left:0.98in;top:0.98in;width:9.04in;height:6.73in')
    expect(html).toContain('zoom:0.65')
    expect(html).toContain('bottom:0.51in')
    expect(html).toContain('Seite 1 von 1')
    expect(html).toContain('@page p0 { size: 11in 8.5in; margin: 0; }')
  })

  it('numbers pages across the sheets of a job and keeps &N at the job total', () => {
    const first = layout(tallWorksheet(120), payloadSetup({ footer: { right: '&P/&N' } }))
    const second = layout(fakeWorksheet(), payloadSetup({ footer: { right: '&P/&N' } }))
    const job = assemblePrintHtml([first, second])
    const total = first.pages.length + 1
    expect(job.pages).toHaveLength(total)
    expect(job.html).toContain(`>1/${total}<`)
    expect(job.html).toContain(`>${total}/${total}<`)
    const subset = assemblePrintHtml([first, second], (page) => page === total)
    expect(subset.pages).toEqual([{ document: 1, page: 0 }])
    expect(subset.html).not.toContain(`>1/${total}<`)
  })

  it('shrinks to fit the width when fit-to-page is on', () => {
    // content 150pt wide (two 100px columns at 0.75), A4 printable ~493pt
    expect(layout(fakeWorksheet(), payloadSetup({ fitToPage: true, fitToWidth: 1 })).scale).toBe(1)
  })

  it('shrinks to fit the height when fitToHeight is set and ignores manual breaks', () => {
    // 200 rows of 15pt need 3000pt; A4 portrait leaves 733.5pt between 0.75in margins.
    const onePage = layout(
      tallWorksheet(200),
      payloadSetup({ fitToPage: true, fitToWidth: 0, fitToHeight: 1 }),
      new Map(),
      undefined,
      { breaks: { rowBreaks: [50, 100], colBreaks: [] } },
    )
    expect(onePage.scale).toBeLessThan(0.25)
    expect(onePage.scale).toBeGreaterThan(0.2)
    expect(onePage.pages).toHaveLength(1)
    const twoPages = layout(
      tallWorksheet(200),
      payloadSetup({ fitToPage: true, fitToWidth: 1, fitToHeight: 2 }),
    )
    expect(twoPages.scale).toBeGreaterThan(onePage.scale)
    expect(twoPages.scale).toBeLessThan(0.5)
    expect(twoPages.pages).toHaveLength(2)
    // Width alone is satisfied at 100%; the height axis decides.
    expect(
      layout(tallWorksheet(200), payloadSetup({ fitToPage: true, fitToWidth: 1, fitToHeight: 0 }))
        .scale,
    ).toBe(1)
    // The saved scale is ignored while fit-to-page is on.
    expect(
      layout(
        tallWorksheet(3),
        payloadSetup({ fitToPage: true, fitToWidth: 1, fitToHeight: 1, scale: 50 }),
      ).scale,
    ).toBe(1)
  })

  it('uses first/even page header/footer variants only when active', () => {
    const plain = layout(tallWorksheet(120), payloadSetup({ header: { center: 'Odd' } }))
    expect(plain.headerFooter.first).toBeNull()
    expect(plain.headerFooter.even).toBeNull()

    const variants = layout(
      tallWorksheet(120),
      payloadSetup({
        header: { center: 'Odd' },
        footer: { center: '&P' },
        firstPage: { header: null, footer: { right: 'First' } },
        evenPages: { header: { left: 'Even' }, footer: null },
      }),
    )
    expect(variants.pages).toHaveLength(3)
    expect(
      variants.pages.map((_page, index) => pageVariant(variants.headerFooter, index, index + 1)),
    ).toEqual(['first', 'even', 'odd'])
    // differentFirst with a blank first header: page 1 prints no header.
    expect(variants.headerFooter.first?.header).toBeNull()
    expect(variants.headerFooter.even?.footer).toBeNull()
    const html = assemblePrintHtml([variants]).html
    expect(html).toContain('First')
    expect(html).toContain('Even')
    // A second sheet after an odd page count: its first page is job page 4
    // (even), its second job page 5 (odd).
    const second = layout(
      tallWorksheet(60),
      payloadSetup({ evenPages: { header: { left: 'Even' }, footer: null } }),
    )
    expect(pageVariant(second.headerFooter, 0, 4)).toBe('even')
    expect(pageVariant(second.headerFooter, 1, 5)).toBe('odd')
  })

  it('uses the saved first page number for fields and odd/even headers', () => {
    const document = layout(
      tallWorksheet(120),
      resolveEffectivePageSetup({}, {
        firstPageNumber: 8,
        differentFirst: true,
        differentOddEven: true,
        firstHeader: '&CStart &P of &N',
        oddHeader: '&COdd &P of &N',
        evenHeader: '&CEven &P of &N',
      }, null),
    )
    const html = assemblePrintHtml([document]).html
    expect(html).toContain('Start 8 of 3')
    expect(html).toContain('Odd 9 of 3')
    expect(html).toContain('Even 10 of 3')

    const selected = assemblePrintHtml([document], (page) => page === 2).html
    expect(selected).toContain('Odd 9 of 3')
    expect(selected).not.toContain('Start 8')
    expect(selected).not.toContain('Even 10')
  })

  it('keeps signed page numbers and selects odd/even headers across zero', () => {
    const setup = resolveEffectivePageSetup({}, {
      firstPageNumber: -2,
      differentOddEven: true,
      oddHeader: '&COdd &P',
      evenHeader: '&CEven &P',
    }, null)
    const document = layout(tallWorksheet(120), setup)
    const html = assemblePrintHtml([document]).html
    expect(html).toContain('Even -2</span>')
    expect(html).toContain('Odd -1</span>')
    expect(html).toContain('Even 0</span>')
    expect(assemblePrintHtml([document], (page) => page === 3).html).toContain('Even 0</span>')
  })

  it('renders a total page offset in the footer when printing a page subset', () => {
    const setup = resolveEffectivePageSetup({}, {
      firstPageNumber: 8,
      oddFooter: '&RPage &P of &N+7',
    }, null)
    const document = layout(tallWorksheet(120), setup)
    const selected = assemblePrintHtml([document], (page) => page === 2).html
    expect(selected).toContain('Page 9 of 10</span>')
  })

  it('puts the &G picture of each variant into its own header', () => {
    const pictures = new Map([
      ['LH', { dataUrl: 'data:image/png;base64,ODD', widthPt: 300, heightPt: 30 }],
      ['CHFIRST', { dataUrl: 'data:image/png;base64,FIRST', widthPt: 100, heightPt: 50 }],
    ])
    const html = assemblePrintHtml([
      layout(
        tallWorksheet(120),
        payloadSetup({
          header: { left: '&G' },
          firstPage: { header: { center: '&G' }, footer: null },
        }),
        pictures,
      ),
    ]).html
    expect(html).toContain('src="data:image/png;base64,ODD"')
    expect(html).toContain('width:400px;height:40px')
    expect(html.indexOf('FIRST')).toBeLessThan(html.indexOf('ODD'))
  })

  it('scales the header/footer with the document unless scaleWithDoc is off', () => {
    const pictures = new Map([
      ['LH', { dataUrl: 'data:image/png;base64,LOGO', widthPt: 442.5, heightPt: 43.5 }],
    ])
    const scaled = assemblePrintHtml([
      layout(
        fakeWorksheet(),
        payloadSetup({ scale: 65, header: { left: '&G' }, footer: { center: 'Seite &P' } }),
        pictures,
      ),
    ]).html
    // 442.5pt * 0.65 = 287.6pt = 383.5px; 43.5pt * 0.65 = 28.3pt = 37.7px
    expect(scaled).toContain('width:383.5px;height:37.7px')
    expect(scaled).toContain('font-size:5.85pt')

    const fixed = assemblePrintHtml([
      layout(
        fakeWorksheet(),
        payloadSetup({
          scale: 65,
          header: { left: '&G' },
          footer: { center: 'Seite &P' },
          headerFooterScaleWithDoc: false,
        }),
        pictures,
      ),
    ]).html
    expect(fixed).toContain('width:590px;height:58px')
    expect(fixed).toContain('font-size:9pt')
  })

  it('sanitizes non-finite workbook dimensions instead of emitting NaNpt', () => {
    const hostile: PrintWorksheet = {
      ...fakeWorksheet(),
      getRowHeight: () => NaN,
      getColumnWidth: () => Infinity,
    }
    const payload = buildSheetPrintPayload(hostile, payloadSetup({}), 'Book.pdf', 'S1')
    expect(payload.html).toContain('<table ')
    expect(payload.html).not.toContain('NaN')
    expect(payload.html).not.toContain('Infinity')
    expect(payload.margins).toEqual({ top: 0, bottom: 0, left: 0, right: 0 })
    expect(payload.scale).toBe(1)
  })
})
