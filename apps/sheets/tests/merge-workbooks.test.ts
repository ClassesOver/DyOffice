/** Merge-workbooks helpers: Excel-style name dedupe and IPC chunk sizing. */
import { describe, expect, it, vi } from 'vitest'
import { chunkRowsFor, dedupeSheetName, mergeSourcesIntoCurrent } from '../src/renderer/merge-workbooks'

describe('dedupeSheetName', () => {
  it('keeps an unused name', () => {
    expect(dedupeSheetName('Data', new Set(['Sheet1']))).toBe('Data')
  })

  it('suffixes like Excel and is case-insensitive', () => {
    expect(dedupeSheetName('Sheet1', new Set(['sheet1']))).toBe('Sheet1 (2)')
    expect(dedupeSheetName('Sheet1', new Set(['Sheet1', 'Sheet1 (2)']))).toBe('Sheet1 (3)')
  })

  it('trims the base so a suffixed name stays within Excel\u2019s 31-character cap', () => {
    const long = 'Regional Sales Summary FY2026 Q' // 31 chars, the maximum
    expect(long).toHaveLength(31)
    const deduped = dedupeSheetName(long, new Set([long]))
    expect(deduped).toBe('Regional Sales Summary FY20 (2)')
    expect(deduped).toHaveLength(31)
    // two-digit suffixes eat one more character of the base
    const taken = new Set([
      long,
      ...Array.from({ length: 8 }, (_, i) => `Regional Sales Summary FY20 (${i + 2})`),
    ])
    const tenth = dedupeSheetName(long, taken)
    expect(tenth).toBe('Regional Sales Summary FY2 (10)')
    expect(tenth).toHaveLength(31)
  })

  it('keeps Unicode characters intact when making room for a suffix', () => {
    const stem = '表'.repeat(26)
    const name = stem + '📊汇总'
    expect(dedupeSheetName(name, new Set([name]))).toBe(stem + ' (2)')
    const fits = '表'.repeat(25) + '📊'
    expect(dedupeSheetName(fits + '汇总', new Set([fits + '汇总']))).toBe(fits + ' (2)')
  })

  it('drops whitespace or an apostrophe exposed at the cut', () => {
    const spaceAtCut = 'Quarterly Budget Review 26 ABCD' // 31 chars, the cut lands after a space
    expect(spaceAtCut).toHaveLength(31)
    expect(dedupeSheetName(spaceAtCut, new Set([spaceAtCut]))).toBe(
      'Quarterly Budget Review 26 (2)',
    )
    const quoteAtCut = "Bob's Shop's Accounts FY26' XXX" // 31 chars, the cut lands after "'"
    expect(quoteAtCut).toHaveLength(31)
    expect(dedupeSheetName(quoteAtCut, new Set([quoteAtCut]))).toBe(
      "Bob's Shop's Accounts FY26 (2)",
    )
  })
})

describe('chunkRowsFor', () => {
  it('keeps merge reads under the Web native range limit', () => {
    expect(chunkRowsFor(1) * 1).toBeLessThanOrEqual(20_000)
    expect(chunkRowsFor(50) * 50).toBeLessThanOrEqual(20_000)
    expect(chunkRowsFor(16_384)).toBe(1)
  })
})

it('rolls back this merge when a later sheet write fails and can retry with the original names', async () => {
  const makeSheet = (id: string, name: string) => ({ getSheetId: () => id, getSheetName: () => name })
  const original = makeSheet('original', 'Current')
  const sheets = [original]
  const workbook = {
    getId: () => 'target', getActiveSheet: () => original, getSheets: () => sheets,
  }
  let fail = true
  const commands = {
    syncExecuteCommand(_id: string, { sheet }: { sheet: { id: string; name: string } }) {
      sheets.push(makeSheet(sheet.id, sheet.name))
      return true
    },
    async executeCommand(id: string, { subUnitId }: { subUnitId: string }) {
      if (id === 'sheet.command.remove-sheet') {
        const index = sheets.findIndex(sheet => sheet.getSheetId() === subUnitId)
        expect(index).toBeGreaterThan(0)
        sheets.splice(index, 1)
        return true
      }
      return !(fail && sheets.length === 3 && id === 'sheet.command.set-range-values')
    },
  }
  const source = {
    sessionId: 'source', name: 'source.xlsx', styles: [],
    sheets: ['First', 'Second'].map(name => ({id:name, name, rowCount:1, columnCount:1, freeze:null})),
  }
  const closeWorkbook = vi.fn(async () => {})
  vi.stubGlobal('window', { desktopApi: {
    readWorkbookRange: async () => ({ cells:[{row:0,column:0,value:5}], rows:[], merges:[], indexingComplete:true }),
    closeWorkbook,
  } })
  const deps = {runtime:{univerAPI:{getActiveWorkbook:()=>workbook},univer:{__getInjector:()=>({get:()=>commands})}},
    lazyWorkbookRef:{current:null},setMessage:vi.fn()}
  const run = () => mergeSourcesIntoCurrent(deps as never, [source as never])
  try {
    await expect(run()).rejects.toThrow()
    expect(sheets).toEqual([original])
    expect(closeWorkbook).toHaveBeenCalledWith('source')
    fail = false
    expect((await run()).sheetNames).toEqual(['First', 'Second'])
    expect(sheets.map(sheet => sheet.getSheetName())).toEqual(['Current', 'First', 'Second'])
  } finally {
    vi.unstubAllGlobals()
  }
})
