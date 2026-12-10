import { getFormatDateInfo } from 'numfmt'
import type { ZipLimits } from '@genoffice/zip-gate'
import { BUILTIN_NUMBER_FORMATS } from '../shared/builtin-number-formats.ts'
import { formatWorkbookNumber } from '../shared/format-workbook-number.ts'
import { finiteDecimalCellValue } from '../shared/decimal-cell-value.ts'
import { booleanCellText, decodeCellMarkup, parseCellText, readSharedStrings } from './xlsx-cell-text.ts'
import { readCellNumberFormats } from './xlsx-style-read.ts'
import { parseRelationships, parseSheetElements, relationshipIdsMatch } from './xlsx-sheets.ts'
import { iterateChildElements } from './xlsx-style-entries.ts'
import { isWorkbookSheetRelationship, readWorkbookPartPath, resolveWorkbookSheetTarget } from './xlsx-workbook-parts.ts'
import { booleanCellValue, decodeCellText, isElement, scopedChildren, sharedStringAt, spreadsheetPartRoot, withNamespaces, worksheetRoot, type ScopedElement } from './xlsx-worksheet-xml.ts'
import { createBufferEntrySource } from './xlsx-zip.ts'

interface SheetRowLimits {
  zip: ZipLimits
  rows: number
  columns: number
  cellCharacters: number
  totalCharacters: number
}

/**
 * A worksheet read as plain text rows — the values as the file stores them.
 *
 * The editable model (readBasicWorkbook) keeps a formula as a formula and
 * drops the value Excel cached for it, which is the wrong answer for a reader
 * that wants the data itself: a data source (the recipient list of a mail
 * merge) holds what the file last calculated. So the cell's own <v> is what
 * this reads, exactly like the pivot source reader does.
 *
 * The first sheet is read unless a sheet is named. genoffice#2097.
 */
export async function readSheetRows(buffer: Uint8Array, sheetName?: string, limits?: SheetRowLimits): Promise<string[][]> {
  const zip = await createBufferEntrySource(buffer, limits?.zip)
  const workbookXml = await zip.readText('xl/workbook.xml')
  const sharedStrings = await readSharedStrings(zip)
  const name = sheetName ?? firstSheetName(workbookXml)
  const worksheetXml = await zip.readText(await resolveWorksheetPath(zip, name))
  const stylesPath = await readWorkbookPartPath(zip, 'styles')
  const dateStyles = (await zip.has(stylesPath))
    ? dateStyleFormats(await zip.readText(stylesPath))
    : new Map<number, string | null>()
  const root = spreadsheetPartRoot(workbookXml)
  const properties = root?.local === 'workbook'
    ? scopedChildren(root).find(child => isElement(child, 'workbookPr', root.namespace))
    : undefined
  const date1904 = booleanCellValue(properties?.attributes.get('date1904') ?? '') === true
  return worksheetRows(worksheetXml, sharedStrings, { dateStyles, date1904 }, limits)
}

/** how a worksheet's numbers read as text */
interface RowTextOptions {
  /** A clock or duration pattern, or null for the ISO calendar representation. */
  dateStyles: ReadonlyMap<number, string | null>
  date1904: boolean
}

/** the built-in number formats that are dates or times (ECMA-376 18.8.30) */
const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51,
  52, 53, 54, 55, 56, 57, 58,
])

/** a custom format code is a date when a date token survives the literals and the colour/condition brackets */
export function isDateFormatCode(code: string): boolean {
  if (hasElapsedToken(code)) return true
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
  if (/[#0?@]/.test(bare) && !/[ymdh]/i.test(bare)) return false
  return /[ymdh]/i.test(bare) || /s/.test(bare)
}

function hasElapsedToken(code: string): boolean {
  return /\[(?:h+|m+|s+)\]/i.test(code.replace(/"[^"]*"|[\\_*]./g, ''))
}

function dateStyleFormats(stylesXml: string): Map<number, string | null> {
  const formats = new Map<number, string | null>()
  for (const [index, format] of readCellNumberFormats(stylesXml).entries()) {
    const code = format.code ?? BUILTIN_NUMBER_FORMATS[format.id]
    if (code && hasElapsedToken(code)) formats.set(index, code)
    else if (code) {
      const {year, month, day, hours, minutes, seconds} = getFormatDateInfo(code)
      if (!year && !month && !day && (hours || minutes || seconds)) formats.set(index, 'hh:mm:ss')
      else if (format.code !== undefined ? isDateFormatCode(code) : BUILTIN_DATE_FORMATS.has(format.id)) formats.set(index, null)
    }
  }
  return formats
}

export function dateStyleIndexes(stylesXml: string): Set<number> {
  return new Set(dateStyleFormats(stylesXml).keys())
}

/** an Excel serial as ISO text: the date, and the time when the serial carries one */
export function serialDateText(serial: number, date1904: boolean): string {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const ms = Math.round(serial * 86_400_000)
  const day = Math.floor(ms / 86_400_000)
  // Excel reserves day 60 in its 1900 calendar for the fictitious leap day.
  const shift = !date1904 && day < 60 ? 86_400_000 : 0
  const date = new Date(epoch + ms + shift)
  if (Number.isNaN(date.getTime())) return String(serial)
  const iso = date.toISOString()
  const dayPart = !date1904 && day === 60 ? '1900-02-29' : iso.slice(0, 10)
  const timePart = iso.slice(11, 19)
  if (day < 0 || (!date1904 && day === 0)) return timePart
  return timePart === '00:00:00' ? dayPart : `${dayPart} ${timePart}`
}

/** the name of the first sheet in workbook.xml */
function firstSheetName(workbookXml: string): string {
  const name = parseSheetElements(workbookXml)[0]?.name
  if (!name) throw new Error('Workbook contains no readable worksheets.')
  return name
}

/** the zero-based column an A1 address names */
function columnIndexOf(address: string): number {
  const match = /^\$?([A-Z]+)\$?[0-9]+$/.exec(address)
  if (!match) return -1
  let column = 0
  for (const character of match[1]!) column = column * 26 + character.charCodeAt(0) - 64
  return column - 1
}

/** the text of one cell, whatever the file stored it as */
function cellText(
  cell: ScopedElement,
  sharedStrings: readonly string[],
  dateFormat: string | null | undefined,
  date1904 = false,
): string {
  const type = cell.attributes.get('t')
  const children = scopedChildren(cell)
  if (type === 'inlineStr') {
    const inline = children.find(child => isElement(child, 'is', cell.namespace))
    return inline ? parseCellText(inline.inner, undefined, inline).value : ''
  }
  const rawValue = children.find(child => isElement(child, 'v', cell.namespace))?.inner
  if (rawValue === undefined) return ''
  if (type === 's') return sharedStringAt(sharedStrings, decodeCellMarkup(rawValue)) ?? ''
  if (type === 'str') return decodeCellText(rawValue)
  if (type === 'b') return booleanCellText(decodeCellMarkup(rawValue))
  // a number keeps the file's own spelling, except that a date-formatted
  // cell reads as a date, not as the serial the file holds
  const text = decodeCellText(rawValue)
  if (dateFormat !== undefined && (type === undefined || type === 'n')) {
    const serial = finiteDecimalCellValue(decodeCellMarkup(rawValue))
    if (serial !== null) {
      // Clock times and durations are independent of the workbook calendar.
      return dateFormat === null ? serialDateText(serial, date1904) : formatWorkbookNumber(serial, dateFormat, false)
    }
  }
  return text
}

/** the rows of a worksheet, in file order; a row that is not there is empty */
function worksheetRows(
  worksheetXml: string,
  sharedStrings: readonly string[],
  options: RowTextOptions,
  limits?: SheetRowLimits,
): string[][] {
  const rows: string[][] = []
  let characters = 0
  const root = worksheetRoot(worksheetXml)
  const data = root && scopedChildren(root).find(child => isElement(child, 'sheetData', root.namespace))
  if (!data) return rows
  for (const rowElement of iterateChildElements(data.inner)) {
    const row = withNamespaces(rowElement, data.namespaces)
    if (!isElement(row, 'row', data.namespace)) continue
    const rowNumber = Number(row.attributes.get('r'))
    const rowIndex = Number.isFinite(rowNumber) && rowNumber > 0 ? rowNumber - 1 : rows.length
    if (limits && rowIndex >= limits.rows) throw new RangeError('Recipient list exceeds its row limit.')
    const cells: string[] = []
    for (const cellElement of iterateChildElements(row.inner)) {
      const cell = withNamespaces(cellElement, row.namespaces)
      if (!isElement(cell, 'c', row.namespace)) continue
      const address = cell.attributes.get('r')
      const column = address ? columnIndexOf(address) : cells.length
      if (column < 0) continue
      if (limits && column >= limits.columns) throw new RangeError('Recipient list exceeds its column limit.')
      const style = Number(cell.attributes.get('s'))
      const value = cellText(
        cell,
        sharedStrings,
        options.dateStyles.get(style),
        options.date1904,
      )
      characters += value.length
      if (limits && (value.length > limits.cellCharacters || characters > limits.totalCharacters)) {
        throw new RangeError('Worksheet text exceeds its size limit.')
      }
      while (cells.length < column) cells.push('')
      cells[column] = value
    }
    while (rows.length < rowIndex) rows.push([])
    rows[rowIndex] = cells
  }
  return rows
}

export async function resolveWorksheetPath(
  reader: { readText(path: string): Promise<string> },
  sheetName: string,
): Promise<string> {
  const workbookXml = await reader.readText('xl/workbook.xml')
  const relationshipId = parseSheetElements(workbookXml).find((element) => element.name === sheetName)?.relationshipId
  if (relationshipId === undefined)
    throw new Error(`Sheet "${sheetName}" was not found in workbook.xml.`)

  const relationshipsXml = await reader.readText('xl/_rels/workbook.xml.rels')
  const relationship = parseRelationships(relationshipsXml).find(({ id }) => relationshipIdsMatch(id, relationshipId))
  if (!relationship?.target || !isWorkbookSheetRelationship(relationship)) {
    throw new Error(`Worksheet relationship ${relationshipId} was not found.`)
  }
  return resolveWorkbookSheetTarget(relationship.target)
}
