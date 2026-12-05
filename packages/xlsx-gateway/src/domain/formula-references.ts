import { MAX_GRID_COLUMNS, MAX_GRID_ROWS } from '../shared/grid-bounds.ts'
import { columnIndex, columnLabel } from './cell-address.ts'

// A1-style token, optionally sheet-qualified: cell, cell range, whole-column
// range, or whole-row range. The leading guard keeps defined-name characters
// from being misread as references. The unquoted sheet qualifier accepts any
// Unicode letter — Excel allows unquoted non-ASCII sheet names (Arabic, CJK),
// and an ASCII-only qualifier made such references invisible to every
// consumer (the formula closure then never loaded their precedents).
export const FORMULA_REFERENCE_PATTERN = new RegExp(
  "(^|[^\\p{L}\\p{N}_.$'!:\\\\])" +
    "(?:('(?:[^']|'')+'|[\\p{L}\\p{N}_][\\p{L}\\p{N}_.]*)!)?" +
    '(\\$?[A-Za-z]{1,3}\\$?[0-9]+(?::\\$?[A-Za-z]{1,3}\\$?[0-9]+)?' +
    '|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}' +
    '|\\$?[0-9]+:\\$?[0-9]+)' +
    '(?![\\p{N}\\p{L}_.\\\\(])',
  'gu',
)

// Names such as YTD2025 and A1048577 resemble cells but lie outside Excel's grid.
export function isCellLikeDefinedName(token: string): boolean {
  const cell = /^([A-Za-z]{1,3})(\d+)$/.exec(token)
  if (!cell) return false
  const row = Number(cell[2])
  return row < 1 || row > MAX_GRID_ROWS || columnIndex(cell[1]!) >= MAX_GRID_COLUMNS
}

/// Separate string literals and structured table headers from reference-bearing
/// code. Keep quoted sheet names and external workbook qualifiers with their addresses.
export function* formulaCodeSegments(formula: string) {
  const markers = /["'[]/g
  const externalSheet = /[\p{L}\p{N}_.]*!/uy
  let start = 0
  for (let match = markers.exec(formula); match !== null; match = markers.exec(formula)) {
    const { index } = match
    const marker = match[0]
    const end =
      marker === '[' ? formulaBracketEnd(formula, index) : formulaQuoteEnd(formula, index, marker)
    markers.lastIndex = end
    if (marker === "'") continue
    let literalEnd = end
    if (marker === '[') {
      externalSheet.lastIndex = end
      // Leave the closing bracket with the address so structural edits can
      // distinguish an external reference while copy still shifts its coordinates.
      if (formula[end - 1] === ']' && externalSheet.test(formula)) literalEnd--
    }
    yield { code: formula.slice(start, index), literal: formula.slice(index, literalEnd) }
    start = literalEnd
  }
  yield { code: formula.slice(start), literal: '' }
}

export function formulaBracketEnd(formula: string, start: number): number {
  let depth = 1
  for (let index = start + 1; index < formula.length; index += 1) {
    const char = formula[index]
    if (char === "'" && /[[\]#'@]/.test(formula[index + 1] ?? '')) index += 1
    else if (char === '[') depth += 1
    else if (char === ']' && --depth === 0) return index + 1
  }
  return formula.length
}

export function formulaQuoteEnd(formula: string, start: number, quote: string): number {
  for (let index = start + 1; index < formula.length; index += 1) {
    if (formula[index] !== quote) continue
    if (formula[index + 1] !== quote) return index + 1
    index += 1
  }
  return formula.length
}

/// Shared-formula expansion (OOXML 18.3.1.40): the master's relative
/// references shift by the follower's (row, column) offset; `$`-anchored
/// components stay put. Null when a shifted reference leaves the sheet.
export function translateSharedFormula(
  formula: string,
  rowDelta: number,
  columnDelta: number,
): string | null {
  const result = translateFormula(formula, rowDelta, columnDelta)
  return result.hasRefError ? null : result.formula
}

/** Copy/fill keeps the expression and replaces each off-grid reference with #REF!. */
export function offsetFormulaRefs(formula: string, rowDelta: number, columnDelta: number): string {
  return translateFormula(formula, rowDelta, columnDelta).formula
}

function translateFormula(formula: string, rowDelta: number, columnDelta: number) {
  if (rowDelta === 0 && columnDelta === 0) return { formula, hasRefError: false }
  let hasRefError = false
  const moveReferences = (segment: string) =>
    segment.replace(
      FORMULA_REFERENCE_PATTERN,
      (_full, lead: string, qualifier: string | undefined, token: string) => {
        const moved = translateSharedToken(token, rowDelta, columnDelta)
        if (moved === null) hasRefError = true
        return `${lead}${qualifier === undefined ? '' : `${qualifier}!`}${moved ?? '#REF!'}`
      },
    )
  let translated = ''
  for (const { code, literal } of formulaCodeSegments(formula)) {
    translated += moveReferences(code) + literal
  }
  return { formula: translated, hasRefError }
}

function translateSharedToken(token: string, rowDelta: number, columnDelta: number): string | null {
  if (isCellLikeDefinedName(token)) return token
  const parts = token.toUpperCase().split(':').map((part) => {
    const cell = /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)$/.exec(part)
    if (cell) {
      const column = translateOrdinal(
        columnIndex(cell[2] ?? 'A'),
        cell[1] === '$' ? 0 : columnDelta,
        MAX_GRID_COLUMNS - 1,
      )
      const row = translateOrdinal(
        Number(cell[4]) - 1,
        cell[3] === '$' ? 0 : rowDelta,
        MAX_GRID_ROWS - 1,
      )
      if (column === null || row === null) return null
      return `${cell[1]}${columnLabel(column)}${cell[3]}${row + 1}`
    }
    const wholeColumn = /^(\$?)([A-Z]{1,3})$/.exec(part)
    if (wholeColumn) {
      const column = translateOrdinal(
        columnIndex(wholeColumn[2] ?? 'A'),
        wholeColumn[1] === '$' ? 0 : columnDelta,
        MAX_GRID_COLUMNS - 1,
      )
      if (column === null) return null
      return `${wholeColumn[1]}${columnLabel(column)}`
    }
    const wholeRow = /^(\$?)([0-9]+)$/.exec(part)
    if (wholeRow) {
      const row = translateOrdinal(
        Number(wholeRow[2]) - 1,
        wholeRow[1] === '$' ? 0 : rowDelta,
        MAX_GRID_ROWS - 1,
      )
      if (row === null) return null
      return `${wholeRow[1]}${row + 1}`
    }
    return part
  })
  if (parts.some((part) => part === null)) return null
  return parts.join(':')
}

function translateOrdinal(value: number, delta: number, maximum: number): number | null {
  const moved = value + delta
  return moved < 0 || moved > maximum ? null : moved
}
