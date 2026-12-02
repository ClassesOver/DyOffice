import { MAX_GRID_COLUMNS, MAX_GRID_ROWS } from '../shared/grid-bounds.ts'
import { columnIndex, columnLabel } from './cell-address.ts'
import {
  FORMULA_REFERENCE_PATTERN,
  formulaCodeSegments,
  isCellLikeDefinedName,
} from './formula-references.ts'

export class StructuralShiftError extends Error {}

export type Axis = 'row' | 'column'

export interface Span {
  readonly start: number
  readonly end: number
}

export interface LinearShift {
  readonly swap?: undefined
  /// 0-based first affected index on the op's axis.
  readonly boundary: number
  /// positive for insert, negative for delete
  readonly delta: number
  /// inclusive deleted index range in the pre-op space, or null for inserts
  readonly deleted: { start: number; end: number } | null
}

/// A whole-row move expressed as two adjacent index blocks swapping places —
/// a bijection over the axis, so positions never map to null.
export interface BlockSwap {
  readonly swap: { readonly first: Span; readonly second: Span }
}

export type Shift = LinearShift | BlockSwap

/// Shifts a single 0-based position; null means it was deleted.
export function movePosition(position: number, shift: Shift): number | null {
  if (shift.swap) {
    const { first, second } = shift.swap
    if (position >= first.start && position <= first.end) {
      return position + (second.end - second.start + 1)
    }
    if (position >= second.start && position <= second.end) {
      return position - (first.end - first.start + 1)
    }
    return position
  }
  if (shift.deleted) {
    if (position >= shift.deleted.start && position <= shift.deleted.end) return null
    return position > shift.deleted.end ? position + shift.delta : position
  }
  return position >= shift.boundary ? position + shift.delta : position
}

/// Shifts an inclusive 0-based range. Deleting part of it shrinks it (Excel
/// semantics for merges, scoped ranges, and SUM-style range references);
/// null only when the whole range is deleted. Inserting inside expands it.
/// For swaps the mapping is three-way: ranges outside or containing the
/// swapped blocks stay put, ranges inside one block move with it, and
/// anything partially overlapping fails closed — there is no faithful
/// single-range image of a torn range.
export function moveRange(
  start: number,
  end: number,
  shift: Shift,
): { start: number; end: number } | null {
  if (shift.swap) {
    const { first, second } = shift.swap
    if (end < first.start || start > second.end) return { start, end }
    if (start <= first.start && end >= second.end) return { start, end }
    if (start >= first.start && end <= first.end) {
      const delta = second.end - second.start + 1
      return { start: start + delta, end: end + delta }
    }
    if (start >= second.start && end <= second.end) {
      const delta = first.end - first.start + 1
      return { start: start - delta, end: end - delta }
    }
    throw new StructuralShiftError(
      'A range partially overlaps the moved rows — the move cannot be saved.',
    )
  }
  if (shift.deleted) {
    const { start: ds, end: de } = shift.deleted
    if (start >= ds && end <= de) return null
    const newStart = start > de ? start + shift.delta : start >= ds ? ds : start
    const newEnd = end > de ? end + shift.delta : end >= ds ? ds - 1 : end
    return newEnd < newStart ? null : { start: newStart, end: newEnd }
  }
  return {
    start: start >= shift.boundary ? start + shift.delta : start,
    end: end >= shift.boundary ? end + shift.delta : end,
  }
}

export function qualifierMatches(qualifier: string, sheetName: string): boolean {
  const unquoted = qualifier.startsWith("'")
    ? qualifier.slice(1, -1).replaceAll("''", "'")
    : qualifier
  return unquoted.toLowerCase() === sheetName.toLowerCase()
}

export function rewriteStructuralFormula(
  formula: string,
  sheetName: string,
  shift: Shift,
  axis: Axis,
  qualifiedOnly: boolean,
  invalidReference: (token: string) => string,
): string {
  let result = ''
  for (const { code, literal } of formulaCodeSegments(formula)) {
    result +=
      code.replace(
        FORMULA_REFERENCE_PATTERN,
        (full, lead: string, qualifier: string | undefined, token: string) => {
          // The closing bracket belongs to an external workbook qualifier.
          if (
            lead === ']' ||
            (qualifier === undefined ? qualifiedOnly : !qualifierMatches(qualifier, sheetName))
          ) {
            return full
          }
          const moved = shiftReferenceToken(token, shift, axis) ?? invalidReference(token)
          return lead + (qualifier === undefined ? '' : qualifier + '!') + moved
        },
      ) + literal
  }
  return result
}

function moveReferenceRange(
  start: number,
  end: number,
  shift: Shift,
  limit: number,
  clip: boolean,
): Span | null {
  const moved = moveRange(Math.min(start, end), Math.max(start, end), shift)
  if (!moved || moved.start >= limit || (!clip && moved.end >= limit)) return null
  const last = Math.min(moved.end, limit - 1)
  return start > end ? { start: last, end: moved.start } : { start: moved.start, end: last }
}

export function shiftReferenceToken(
  token: string,
  shift: Shift,
  axis: Axis,
  clipToGrid = false,
): string | null {
  if (isCellLikeDefinedName(token)) return token
  token = token.toUpperCase()
  const limit = axis === 'column' ? MAX_GRID_COLUMNS : MAX_GRID_ROWS
  const wholeColumn = /^(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})$/.exec(token)
  const whole = wholeColumn ?? /^(\$?)([0-9]+):(\$?)([0-9]+)$/.exec(token)
  if (whole?.[2] && whole[4]) {
    const rangeAxis = wholeColumn ? 'column' : 'row'
    if (axis !== rangeAxis) return token
    const parse = wholeColumn ? columnIndex : (label: string) => Number(label) - 1
    const format = wholeColumn ? columnLabel : (index: number) => String(index + 1)
    const start = parse(whole[2])
    const end = parse(whole[4])
    if (clipToGrid && (start < 0 || end >= limit || start > end)) return null
    const moved = moveReferenceRange(start, end, shift, limit, clipToGrid)
    return moved && `${whole[1]}${format(moved.start)}:${whole[3]}${format(moved.end)}`
  }
  const parts = token.split(':')
  const cells = parts.map((part) => /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)$/.exec(part))
  if (cells.some((cell) => cell === null)) return token
  const parsed = cells.map((cell) => ({
    colDollar: cell?.[1] ?? '',
    column: columnIndex(cell?.[2] ?? 'A'),
    rowDollar: cell?.[3] ?? '',
    row: Number(cell?.[4]) - 1,
  }))
  const first = parsed[0]
  if (!first) return token
  if (parsed.length === 1) {
    const moved = movePosition(axis === 'row' ? first.row : first.column, shift)
    if (moved === null || moved >= limit) return null
    const row = axis === 'row' ? moved : first.row
    const column = axis === 'column' ? moved : first.column
    return `${first.colDollar}${columnLabel(column)}${first.rowDollar}${row + 1}`
  }
  const second = parsed[1]
  if (!second) return token
  const rowStart = clipToGrid ? Math.min(first.row, second.row) : first.row
  const rowEnd = clipToGrid ? Math.max(first.row, second.row) : second.row
  const columnStart = clipToGrid ? Math.min(first.column, second.column) : first.column
  const columnEnd = clipToGrid ? Math.max(first.column, second.column) : second.column
  const moved =
    axis === 'row'
      ? moveReferenceRange(rowStart, rowEnd, shift, limit, clipToGrid)
      : moveReferenceRange(columnStart, columnEnd, shift, limit, clipToGrid)
  if (!moved) return null
  const startRow = axis === 'row' ? moved.start : rowStart
  const endRow = axis === 'row' ? moved.end : rowEnd
  const startColumn = axis === 'column' ? moved.start : columnStart
  const endColumn = axis === 'column' ? moved.end : columnEnd
  return (
    `${first.colDollar}${columnLabel(startColumn)}${first.rowDollar}${startRow + 1}` +
    `:${second.colDollar}${columnLabel(endColumn)}${second.rowDollar}${endRow + 1}`
  )
}
