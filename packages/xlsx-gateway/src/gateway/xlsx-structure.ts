/// Structural row/column transforms for worksheet XML. Operations replay in
/// order; each rewrites row/cell addresses, same-sheet formula references,
/// merges, and range-scoped features (hyperlinks, autoFilter, data
/// validations, conditional formatting). Anything that cannot be shifted
/// safely throws — the save must fail closed rather than corrupt references.

import type { WorkbookStyleEdit } from '../shared/edit-schemas.ts'
import { MAX_GRID_COLUMNS, MAX_GRID_ROWS } from '../shared/grid-bounds.ts'
import { rewriteChartReferences } from './xlsx-chart-references.ts'
import { workbookNameParts } from './xlsx-defined-names.ts'
import { isDrawingNamespace } from './xlsx-drawing-anchors.ts'
import { rewriteWorksheetValidations } from './xlsx-dv.ts'
import { decodeXmlText } from './xlsx-escapes.ts'
import { readRelationshipId, readRootOpening, readRootStartTag } from './xlsx-namespace.ts'
import { childElements } from './xlsx-style-entries.ts'
import { rewriteWorksheetVisualReferences } from './xlsx-visual-references.ts'
import {
  applyPatches,
  elementText,
  isElement,
  patchElement,
  prefixOf,
  scopedChildren,
  spreadsheetPartRoot,
  withBody,
  withNamespaces,
  X14_XMLNS,
  worksheetRoot,
  type ScopedElement,
  type XmlPatch,
} from './xlsx-worksheet-xml.ts'

export type StructuralOp =
  | {
      readonly kind: 'insert-rows' | 'remove-rows' | 'insert-cols' | 'remove-cols'
      readonly index: number
      readonly count: number
    }
  /// Whole-row move: rows [index, index+count) relocate to sit before the
  /// pre-move row `before`. A bijection (nothing is deleted), so row
  /// attributes travel with their rows and references never turn into #REF!.
  | {
      readonly kind: 'move-rows'
      readonly index: number
      readonly count: number
      readonly before: number
    }
  | { readonly kind: 'merge-cells' | 'unmerge-cells'; readonly range: CellArea }
  /// size: points for rows, character width for columns; null = sheet default.
  | {
      readonly kind: 'set-row-size' | 'set-col-size'
      readonly start: number
      readonly end: number
      readonly size: number | null
    }
  | {
      readonly kind: 'set-rows-hidden' | 'set-cols-hidden'
      readonly start: number
      readonly end: number
      readonly hidden: boolean
    }
  /// Column default format (Excel select-all/full-column semantics): resolved
  /// against each existing <col>'s style so widths/outline attrs survive.
  | {
      readonly kind: 'set-col-style'
      readonly start: number
      readonly end: number
      readonly style: WorkbookStyleEdit
    }
  /// level: absolute outline level 0-7 (0 removes the attribute); an omitted
  /// collapsed leaves the file's collapsed flag untouched.
  | {
      readonly kind: 'set-rows-outline' | 'set-cols-outline'
      readonly start: number
      readonly end: number
      readonly level: number
      readonly collapsed?: boolean
    }
  /// sheetPr/outlinePr summary placement; true is the schema default and
  /// drops the attribute.
  | {
      readonly kind: 'set-outline-pr'
      readonly summaryBelow: boolean
      readonly summaryRight: boolean
    }

export type AxisAttributeOp = Extract<StructuralOp, { start: number }>

/// True for operations that shift coordinates or reshape merges — the ones
/// whose sibling parts (drawing anchors, table ranges, calcChain) must move
/// with the sheet. Sizing and visibility changes don't move anything.
export function isShiftingOp(op: StructuralOp): boolean {
  return 'index' in op || 'range' in op
}

export interface CellArea {
  readonly startRow: number
  readonly endRow: number
  readonly startColumn: number
  readonly endColumn: number
}

export type RowColumnOp = Extract<StructuralOp, { index: number }>

export class StructuralShiftError extends Error {}

export function inferWorksheetAddresses(worksheetXml: string): string {
  // Most sheets already have canonical addresses, so avoid parsing them twice on save.
  if (!/<(?:[^\s<>/:]+:)?(?:row|c)(?=[\s/>])(?!\s+r="(?:[A-Z]{1,3})?[1-9][0-9]*")/.test(worksheetXml)) {
    return worksheetXml
  }
  const sheetData = worksheetData(worksheetXml)
  if (!sheetData) return worksheetXml
  const parts: string[] = []
  let cursor = 0
  const normalizeAddress = (element: ScopedElement, offset: number, address: string) => {
    const existing = worksheetTagAttribute(element.opening, 'r')
    const encoded = escapeXmlAttribute(address)
    if (existing?.[0].trimStart() === `r="${encoded}"`) return
    parts.push(worksheetXml.slice(cursor, offset))
    cursor = offset + element.opening.length
    const opening = existing
      ? element.opening.slice(0, existing.index) + element.opening.slice(existing.index + existing[0].length)
      : element.opening
    parts.push(addTagAttribute(opening, 'r', encoded))
  }
  const dataOffset = sheetData.start + sheetData.opening.length
  for (const { row, rowNumber } of worksheetRowPositions(sheetData)) {
    const rowOffset = dataOffset + row.start
    normalizeAddress(row, rowOffset, String(rowNumber))
    const cellOffset = rowOffset + row.opening.length
    let nextColumn = 0
    for (const cell of scopedChildren(row)) {
      if (!isElement(cell, 'c', row.namespace)) continue
      const explicit = cell.attributes.get('r')
      const column = worksheetCellColumn(explicit, nextColumn)
      nextColumn = column + 1
      normalizeAddress(cell, cellOffset + cell.start, explicit ?? `${columnToLetters(column)}${rowNumber}`)
    }
  }
  return parts.length === 0 ? worksheetXml : parts.join('') + worksheetXml.slice(cursor)
}

const worksheetAttributes = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function worksheetTagAttribute(tag: string, name: string): RegExpExecArray | undefined {
  // Consume whole attributes so another attribute's text cannot look like an address.
  for (const attribute of tag.matchAll(worksheetAttributes)) {
    if (attribute[1] === name) return attribute
  }
  return undefined
}

export function readWorksheetTagAttribute(tag: string, name: string): string | undefined {
  const attribute = worksheetTagAttribute(tag, name)
  return attribute?.[2] ?? attribute?.[3]
}

export function omitWorksheetTagAttributes(tag: string, names: readonly string[]): string {
  return tag.replace(worksheetAttributes, (attribute, name: string) =>
    names.includes(name) ? '' : attribute,
  )
}

export function updateWorksheetTagAttribute(
  tag: string,
  name: string,
  value: string | null,
): string {
  const attribute = worksheetTagAttribute(tag, name)
  if (attribute === undefined) return value === null ? tag : addTagAttribute(tag, name, value)
  const replacement = value === null ? '' : ` ${name}="${value}"`
  return (
    tag.slice(0, attribute.index) + replacement + tag.slice(attribute.index + attribute[0].length)
  )
}

function addTagAttribute(tag: string, name: string, value: string): string {
  const nameEnd = /^<[^ \t\r\n/>]+/.exec(tag)?.[0].length ?? 1
  return `${tag.slice(0, nameEnd)} ${name}="${value}"${tag.slice(nameEnd)}`
}

function readPositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/.test(value)) return undefined
  const number = Number(value)
  return number > 0 && Number.isSafeInteger(number) ? number : undefined
}

// Even a cell with an unusable address advances the cursor for the next cell.
function worksheetCellColumn(address: string | undefined, fallback: number): number {
  return (address === undefined ? null : parseA1(address))?.column ?? fallback
}

export function parseGridCellAddress(address: string): { row: number; column: number } | undefined {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(address)
  if (!match?.[1] || !match[2]) return undefined
  const row = Number(match[2]) - 1
  const column = lettersToColumn(match[1])
  return row < MAX_GRID_ROWS && column < MAX_GRID_COLUMNS ? { row, column } : undefined
}

// Direct SpreadsheetML children, with offsets relative to the full worksheet XML.
export function worksheetChildren(xml: string): ScopedElement[] {
  const root = worksheetRoot(xml)
  if (!root) return []
  const offset = root.start + root.opening.length
  return scopedChildren(root)
    .filter((child) => child.namespace === root.namespace)
    .map((child) => ({ ...child, start: offset + child.start }))
}

export function worksheetData(xml: string): ScopedElement | undefined {
  return worksheetChildren(xml).find((child) => child.local === 'sheetData')
}

export function* worksheetRowPositions(sheetData: ScopedElement) {
  let rowNumber = 0
  for (const row of scopedChildren(sheetData)) {
    if (!isElement(row, 'row', sheetData.namespace)) continue
    rowNumber = readPositiveInteger(row.attributes.get('r')) ?? rowNumber + 1
    yield { row, rowNumber }
  }
}

export function* worksheetCellPositions(sheetData: ScopedElement) {
  for (const { row, rowNumber } of worksheetRowPositions(sheetData)) {
    let nextColumn = 0
    for (const cell of scopedChildren(row)) {
      if (!isElement(cell, 'c', row.namespace)) continue
      const address = cell.attributes.get('r')
      const position = address === undefined
        ? { row: rowNumber - 1, column: nextColumn }
        : parseGridCellAddress(address)
      nextColumn = (position?.column ?? worksheetCellColumn(address, nextColumn)) + 1
      if (position && position.row < MAX_GRID_ROWS && position.column < MAX_GRID_COLUMNS) {
        yield { ...position, cell }
      }
    }
  }
}

export function applyStructuralOps(
  worksheetXml: string,
  ops: readonly StructuralOp[],
  sheetName: string,
  /// Interns base-xf + delta into cellXfs and returns the new index; required
  /// for 'set-col-style' ops (undefined drops them — caller must supply it
  /// whenever such ops exist).
  resolveColStyle?: (baseXfIndex: number, delta: WorkbookStyleEdit) => number,
): string {
  let xml = ops.length === 0 ? worksheetXml : inferWorksheetAddresses(worksheetXml)
  let outlineTouched = false
  for (const op of ops) {
    if ('start' in op) {
      outlineTouched ||= 'level' in op
      xml =
        op.kind === 'set-row-size' ||
        op.kind === 'set-rows-hidden' ||
        op.kind === 'set-rows-outline'
          ? applyRowAttributeOp(xml, op)
          : applyColAttributeOp(xml, op, resolveColStyle)
      continue
    }
    if ('summaryBelow' in op) {
      xml = applyOutlinePr(xml, op)
      continue
    }
    if (!('index' in op)) {
      xml = applyMergeOp(xml, op)
      continue
    }
    const axis: Axis = axisOf(op)
    const shift = toShift(op)
    if (!shift.swap) xml = materializeSharedGroupsTheShiftBreaks(xml, sheetName, shift, axis, true)
    const moveReference = (ref: string) => moveRefRange(ref, shift, axis)
    const moveFormula = (formula: string) => shiftFormulaText(formula, sheetName, shift, axis)
    xml = shiftProtectedRanges(xml, moveReference)
    xml = rewriteWorksheetHyperlinks(
      xml,
      (location) => shiftLocalHyperlinkLocation(location, sheetName, shift, axis),
      moveReference,
    )
    xml = axis === 'column'
      ? transformColumnOperation(xml, sheetName, shift)
      : transformSheetRows(xml, sheetName, shift)
    xml = shiftWorksheetMerges(xml, shift, axis)
    xml = transformWorksheetAutoFilters(xml, shift, axis)
    const moveSqref = (sqref: string) => shiftSqref(sqref, moveReference)
    xml = rewriteWorksheetValidations(xml, moveFormula, moveSqref)
    xml = rewriteWorksheetVisualReferences(xml, moveFormula, moveSqref)
    xml = shiftWorksheetPrintLayout(xml, shift, axis)
  }
  if (outlineTouched) xml = syncOutlineSummaryLevels(xml)
  return shiftOleObjectAnchors(xml, ops)
}

/// Embedded OLE objects anchor through the worksheet's own `<oleObjects>`
/// (`objectPr/anchor` with drawing-style from/to markers), not the drawing
/// part, so `shiftDrawingAnchors` never sees them. The renderer shifts the
/// in-memory `ole` visual on inserts/deletes; the saved anchor has to follow
/// or the object jumps back over the wrong cells on reopen.
export function shiftOleObjectAnchors(worksheetXml: string, ops: readonly StructuralOp[]): string {
  if (!worksheetXml.includes('oleObjects')) return worksheetXml
  const shifts = rowColumnOps(ops)
  if (!shifts.length) return worksheetXml
  let xml = worksheetXml
  for (const op of shifts) {
    const shift = toShift(op)
    const axis = axisOf(op) === 'row' ? 'row' : 'col'
    const patches = worksheetChildren(xml).flatMap((section) => {
      if (section.local !== 'oleObjects') return []
      const updated = rewriteAnchorBranches(section, (object) => {
        if (!isElement(object, 'oleObject', section.namespace)) return object.xml
        const oleMarkup = (node: ScopedElement) =>
          node.namespace === section.namespace || node.namespace === X14_XMLNS
        return rewriteAnchorChildren(object, (properties) => {
          if (properties.local !== 'objectPr' || !oleMarkup(properties)) return properties.xml
          return rewriteAnchorChildren(properties, (anchor) =>
            anchor.local === 'anchor' && oleMarkup(anchor)
              ? rewriteCellAnchor(
                  anchor,
                  shift,
                  axis,
                  true,
                  oleMarkup,
                  (node) => oleMarkup(node) || isDrawingNamespace(node.namespace),
                )
              : anchor.xml,
          )
        })
      })
      return updated === section.xml ? [] : [patchElement(section, updated)]
    })
    xml = applyPatches(xml, patches)
  }
  return xml
}

/// Legacy VML shapes carry an `<x:Anchor>` of eight comma-separated values:
/// col, colOff(px), row, rowOff(px), col2, colOff2, row2, rowOff2. Only the
/// OLE object shapes (`ObjectType="Pict"`) shift here — the renderer places
/// the object by that anchor when the x14 `objectPr` has none. Note shapes
/// are shifted alongside the separate comments parts by the note writer.
export function shiftVmlObjectAnchors(vmlXml: string, ops: readonly StructuralOp[]): string {
  const shifting = rowColumnOps(ops)
  if (shifting.length === 0 || !vmlXml.includes('ObjectType="Pict"')) return vmlXml
  return vmlXml.replace(/<v:shape\b[\s\S]*?<\/v:shape>/g, (shape) => {
    if (!/<x:ClientData\b[^>]*\bObjectType="Pict"/.test(shape)) return shape
    return shape.replace(
      /(<x:Anchor>)([^<]*)(<\/x:Anchor>)/,
      (_m, open: string, inner: string, close: string) => {
        const values = inner.split(',').map((part) => Number(part.trim()))
        if (values.length !== 8 || values.some((value) => !Number.isFinite(value))) return _m
        return `${open}${shiftVmlAnchorValues(values, shifting).join(', ')}${close}`
      },
    )
  })
}

/// Mirrors the drawing-anchor rules: swaps judge from/to as a pair, deletes
/// clamp marks inside the span to its start with a zeroed pixel offset.
function shiftVmlAnchorValues(values: readonly number[], ops: readonly RowColumnOp[]): number[] {
  const next = [...values]
  for (const op of ops) {
    const shift = toShift(op)
    // [col, colOff, row, rowOff, col2, colOff2, row2, rowOff2]
    const from = axisOf(op) === 'row' ? 2 : 0
    const to = from + 4
    if (shift.swap) {
      const moved = moveRange(next[from]!, next[to]!, shift)
      if (moved) {
        next[from] = moved.start
        next[to] = moved.end
      }
      continue
    }
    for (const at of [from, to]) {
      const moved = moveAnchorMark(next[at]!, shift)
      next[at] = moved.position
      if (moved.clamped) next[at + 1] = 0
    }
  }
  return next
}

export function applyOutlinePr(
  xml: string,
  op: Extract<StructuralOp, { summaryBelow: boolean }>,
): string {
  const root = worksheetRoot(xml)
  if (!root) return xml
  const sheetPr = scopedChildren(root).find((child) => isElement(child, 'sheetPr', root.namespace))
  const qualifier = prefixOf(sheetPr?.name ?? root.name)
  const offset = root.start + root.opening.length
  const attrs =
    (op.summaryBelow ? '' : ' summaryBelow="0"') + (op.summaryRight ? '' : ' summaryRight="0"')
  const element = attrs === '' ? '' : `<${qualifier}outlinePr${attrs}/>`
  if (!sheetPr) {
    return element === '' ? xml : xml.slice(0, offset) +
      `<${qualifier}sheetPr>${element}</${qualifier}sheetPr>` + xml.slice(offset)
  }

  const children = scopedChildren(sheetPr)
  const outline = children.find((child) => isElement(child, 'outlinePr', sheetPr.namespace))
  let body = sheetPr.inner
  if (outline) {
    const keptOpening = omitWorksheetTagAttributes(outline.opening, ['summaryBelow', 'summaryRight'])
    const opening = keptOpening.replace(/(\s*\/?>)$/, (_end, suffix) => attrs + suffix)
    const otherAttributes = [...outline.attributes.keys()].some((name) => name !== 'summaryBelow' && name !== 'summaryRight')
    const replacement = attrs || otherAttributes || outline.inner.trim()
      ? opening + outline.xml.slice(outline.opening.length)
      : ''
    body = body.slice(0, outline.start) + replacement + body.slice(outline.start + outline.xml.length)
  } else if (element !== '') {
    // Schema order: tabColor, outlinePr, pageSetUpPr.
    const next = children.find((child) => isElement(child, 'pageSetUpPr', sheetPr.namespace))
    const at = next?.start ?? body.length
    body = body.slice(0, at) + element + body.slice(at)
  }
  if (body === sheetPr.inner) return xml
  const updated = { ...sheetPr, start: offset + sheetPr.start }
  const keepProperties = body.trim() !== '' || sheetPr.attributes.size > 0
  return applyPatches(xml, [patchElement(updated, keepProperties ? withBody(sheetPr, body) : '')])
}

/// Excel sizes the outline gutter from the largest real row and column levels.
function syncOutlineSummaryLevels(xml: string): string {
  const children = worksheetChildren(xml)
  const data = children.find((child) => child.local === 'sheetData')
  const cols = children.find((child) => child.local === 'cols')
  const format = children.find((child) => child.local === 'sheetFormatPr')
  let maxRow = 0
  let maxCol = 0
  for (const { row } of data ? worksheetRowPositions(data) : []) {
    maxRow = Math.max(maxRow, readPositiveInteger(row.attributes.get('outlineLevel')) ?? 0)
  }
  for (const col of cols ? scopedChildren(cols) : []) {
    if (isElement(col, 'col', cols?.namespace))
      maxCol = Math.max(maxCol, readPositiveInteger(col.attributes.get('outlineLevel')) ?? 0)
  }
  const attrs = (maxRow ? ` outlineLevelRow="${maxRow}"` : '') + (maxCol ? ` outlineLevelCol="${maxCol}"` : '')
  if (format) {
    const kept = omitWorksheetTagAttributes(format.opening, ['outlineLevelRow', 'outlineLevelCol'])
    const opening = kept.replace(/(\s*\/?>)$/, (_end, suffix) => attrs + suffix)
    return applyPatches(xml, [patchElement(format, opening + format.xml.slice(format.opening.length))])
  }
  const anchor = cols ?? data
  if (!anchor || (!maxRow && !maxCol)) return xml
  const qualifier = prefixOf(readRootOpening(xml)?.name ?? '')
  return xml.slice(0, anchor.start) + `<${qualifier}sheetFormatPr defaultRowHeight="15"${attrs}/>` + xml.slice(anchor.start)
}

function toRef(range: CellArea): string {
  return (
    `${columnToLetters(range.startColumn)}${range.startRow + 1}` +
    `:${columnToLetters(range.endColumn)}${range.endRow + 1}`
  )
}

function applyMergeOp(xml: string, op: Extract<StructuralOp, { range: CellArea }>): string {
  const children = worksheetChildren(xml)
  const section = children.find((child) => child.local === 'mergeCells')
  const ref = toRef(op.range)
  if (op.kind === 'unmerge-cells') {
    return section ? rewriteMergeSection(xml, section, (oldRef) =>
      comparableMergeRef(oldRef) === ref ? null : oldRef) : xml
  }
  if (section) return rewriteMergeSection(xml, section, (oldRef) => oldRef, ref)

  const data = children.find((child) => child.local === 'sheetData')
  if (!data) {
    throw new StructuralShiftError('Worksheet has no sheetData element.')
  }
  // Insert after the last applicable predecessor in SpreadsheetML schema order.
  const preceding = ['sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios',
    'autoFilter', 'sortState', 'dataConsolidate', 'customSheetViews']
  const anchor = children.reverse().find((child) => preceding.includes(child.local)) ?? data
  const at = anchor.start + anchor.xml.length
  const qualifier = prefixOf(readRootOpening(xml)?.name ?? '')
  const newSection = `<${qualifier}mergeCells count="1"><${qualifier}mergeCell ref="${ref}"/></${qualifier}mergeCells>`
  return xml.slice(0, at) + newSection + xml.slice(at)
}

function comparableMergeRef(ref: string): string {
  return ref.replaceAll('$', '').toUpperCase()
}

function rewriteMergeSection(
  xml: string,
  section: ScopedElement,
  move: (ref: string) => string | null,
  addition?: string,
): string {
  const parts: string[] = []
  let cursor = 0
  let count = 0
  let alreadyPresent = false
  for (const child of scopedChildren(section)) {
    if (!isElement(child, 'mergeCell', section.namespace)) continue
    const ref = child.attributes.get('ref')
    if (ref === undefined) {
      count += 1
      continue
    }
    const moved = move(ref)
    if (moved !== null) count += 1
    alreadyPresent ||= addition !== undefined && comparableMergeRef(ref) === addition
    if (moved === ref) continue
    const replacement = moved === null
      ? ''
      : updateWorksheetTagAttribute(child.opening, 'ref', escapeXmlAttribute(moved)) +
        child.xml.slice(child.opening.length)
    parts.push(section.inner.slice(cursor, child.start), replacement)
    cursor = child.start + child.xml.length
  }

  const append = addition !== undefined && !alreadyPresent
  if (parts.length === 0 && !append) return xml
  let body = parts.join('') + section.inner.slice(cursor)
  if (append) {
    const qualifier = prefixOf(section.name)
    body += `<${qualifier}mergeCell ref="${addition}"/>`
    count += 1
  }
  const hasOtherAttributes = [...section.attributes.keys()].some((name) => name !== 'count')
  if (count === 0 && body.trim() === '' && !hasOtherAttributes) {
    return applyPatches(xml, [patchElement(section, '')])
  }
  const opening = updateWorksheetTagAttribute(section.opening, 'count', String(count))
  const replacement = opening.endsWith('/>')
    ? opening.slice(0, -2) + '>' + body + `</${section.name}>`
    : opening + body + section.xml.slice(section.opening.length + section.inner.length)
  return applyPatches(xml, [patchElement(section, replacement)])
}

function shiftWorksheetMerges(xml: string, shift: Shift, axis: Axis): string {
  if (!xml.includes('mergeCells')) return xml
  const section = worksheetChildren(xml).find((child) => child.local === 'mergeCells')
  return section ? rewriteMergeSection(xml, section, (ref) => {
    const comparable = comparableMergeRef(ref)
    const moved = moveRefRange(comparable, shift, axis)
    return moved === comparable ? ref : moved
  }) : xml
}

function formatSize(size: number): string {
  return String(Math.round(size * 100) / 100)
}

/// Sets `ht`/`customHeight` or `hidden` on every row in the span. Rows the
/// file never materialized are created in order — but only when the op sets
/// something (a default-reset on a missing row is already the default).
function applyRowAttributeOp(xml: string, op: AxisAttributeOp): string {
  if ('style' in op) return xml
  // Do not materialize rows outside the Excel grid, even for direct callers.
  const start = Math.max(0, op.start)
  const end = Math.min(op.end, MAX_GRID_ROWS - 1)
  if (start > end) return xml

  let names: string[]
  let attributes: string
  if ('size' in op) {
    names = ['ht', 'customHeight']
    attributes = op.size === null ? '' : ` ht="${formatSize(op.size)}" customHeight="1"`
  } else if ('level' in op) {
    names = op.collapsed === undefined ? ['outlineLevel'] : ['outlineLevel', 'collapsed']
    attributes = (op.level > 0 ? ` outlineLevel="${op.level}"` : '') + (op.collapsed ? ' collapsed="1"' : '')
  } else {
    names = ['hidden']
    attributes = op.hidden ? ' hidden="1"' : ''
  }

  const data = worksheetData(xml)
  if (!data) {
    if (attributes === '') return xml
    throw new StructuralShiftError('Worksheet has no sheetData element.')
  }
  const rows = [...worksheetRowPositions(data)]
  const existing = attributes === '' ? undefined : new Set(rows.map(({ rowNumber }) => rowNumber - 1))
  const qualifier = prefixOf(data.name)
  const parts: string[] = []
  let cursor = 0
  let next = start
  const insertBefore = (rowIndex: number, offset: number) => {
    if (!existing) return
    for (; next < rowIndex && next <= end; next += 1) {
      if (existing.has(next)) continue
      if (cursor < offset) parts.push(data.inner.slice(cursor, offset))
      parts.push(`<${qualifier}row r="${next + 1}"${attributes}/>`)
      cursor = offset
    }
  }

  for (const { row, rowNumber } of rows) {
    const rowIndex = rowNumber - 1
    insertBefore(rowIndex, row.start)
    if (rowIndex < start || rowIndex > end) continue
    const kept = omitWorksheetTagAttributes(row.opening, names)
    const opening = kept.replace(/(\s*\/?>)$/, (_end, suffix) => attributes + suffix)
    if (opening === row.opening) continue
    parts.push(data.inner.slice(cursor, row.start), opening)
    cursor = row.start + row.opening.length
  }
  insertBefore(end + 1, data.inner.length)
  if (parts.length === 0) return xml
  const body = parts.join('') + data.inner.slice(cursor)
  return applyPatches(xml, [patchElement(data, withBody(data, body))])
}

interface ColDefinition {
  name: string
  tail: string
  min: number
  max: number
  /// Attributes other than min/max, in original order.
  attrs: Map<string, string>
}

/// Rewrites the `<cols>` section for a width or visibility change. Existing
/// `<col>` ranges overlapping the span are split so untouched columns keep
/// their exact attributes.
function applyColAttributeOp(
  xml: string,
  op: AxisAttributeOp,
  resolveColStyle?: (baseXfIndex: number, delta: WorkbookStyleEdit) => number,
): string {
  if ('style' in op && resolveColStyle === undefined) return xml
  const children = worksheetChildren(xml)
  const section = children.find((child) => child.local === 'cols')
  const existing: ColDefinition[] = []
  const originalBody = section?.inner ?? ''
  const untouched: string[] = []
  let past = 0
  for (const element of section ? scopedChildren(section) : []) {
    if (!isElement(element, 'col', section?.namespace)) continue
    const min = readPositiveInteger(element.attributes.get('min'))
    const max = readPositiveInteger(element.attributes.get('max'))
    if (min === undefined || max === undefined || min > max || max > MAX_GRID_COLUMNS) continue
    const attrs = new Map(element.attributes)
    attrs.delete('min')
    attrs.delete('max')
    const tail = element.opening.endsWith('/>') ? '/>' : '>' + element.xml.slice(element.opening.length)
    existing.push({ name: element.name, tail, min: min - 1, max: max - 1, attrs })
    untouched.push(originalBody.slice(past, element.start))
    past = element.start + element.xml.length
  }
  const qualifier = prefixOf(section?.name ?? readRootOpening(xml)?.name ?? '')

  const patch = (attrs: Map<string, string>): Map<string, string> => {
    const next = new Map(attrs)
    if ('style' in op) {
      const base = Number(next.get('style') ?? 0)
      next.set('style', String(resolveColStyle!(Number.isInteger(base) ? base : 0, op.style)))
    } else if ('size' in op) {
      next.delete('width')
      next.delete('customWidth')
      next.delete('bestFit')
      if (op.size !== null) {
        next.set('width', String(op.size))
        next.set('customWidth', '1')
      }
    } else if ('level' in op) {
      next.delete('outlineLevel')
      if (op.level > 0) next.set('outlineLevel', String(op.level))
      if (op.collapsed !== undefined) {
        next.delete('collapsed')
        if (op.collapsed) next.set('collapsed', '1')
      }
    } else {
      next.delete('hidden')
      if (op.hidden) next.set('hidden', '1')
    }
    return next
  }

  const result: ColDefinition[] = []
  for (const col of existing) {
    if (col.max < op.start || col.min > op.end) {
      result.push(col)
      continue
    }
    if (col.min < op.start)
      result.push({ ...col, max: op.start - 1 })
    result.push({
      ...col,
      min: Math.max(col.min, op.start),
      max: Math.min(col.max, op.end),
      attrs: patch(col.attrs),
    })
    if (col.max > op.end) result.push({ ...col, min: op.end + 1 })
  }
  // Span parts no existing <col> covered get an element carrying only the
  // change (unless the change is a reset back to the default).
  const setsSomething =
    'style' in op
      ? true
      : 'size' in op
        ? op.size !== null
        : 'level' in op
          ? op.level > 0 || op.collapsed === true
          : op.hidden
  if (setsSomething) {
    const covered = result
      .filter((col) => col.max >= op.start && col.min <= op.end)
      .sort((left, right) => left.min - right.min)
    let cursor = op.start
    const gaps: Array<{ min: number; max: number }> = []
    for (const col of covered) {
      if (col.min > cursor) gaps.push({ min: cursor, max: col.min - 1 })
      cursor = Math.max(cursor, col.max + 1)
    }
    if (cursor <= op.end) gaps.push({ min: cursor, max: op.end })
    for (const gap of gaps) {
      result.push({ name: qualifier + 'col', tail: '/>', ...gap, attrs: patch(new Map()) })
    }
  }

  const kept = result
    .filter((col) => col.attrs.size > 0 || col.tail !== '/>')
    .sort((left, right) => left.min - right.min)
  const serialized = kept
    .map((col) => {
      const attributes = [...col.attrs].map(([name, value]) => ` ${name}="${escapeXmlAttribute(value)}"`).join('')
      return `<${col.name} min="${col.min + 1}" max="${col.max + 1}"${attributes}${col.tail}`
    })
    .join('')
  const body = serialized + untouched.join('') + originalBody.slice(past)
  if (section) {
    const keepSection = body.trim() !== '' || section.attributes.size > 0
    const replacement = keepSection ? withBody(section, body) : ''
    return applyPatches(xml, [patchElement(section, replacement)])
  }
  if (body === '') return xml
  // Schema order places cols immediately before sheetData.
  const sheetData = children.find((child) => child.local === 'sheetData')
  if (!sheetData) throw new StructuralShiftError('Worksheet has no sheetData element.')
  return xml.slice(0, sheetData.start) + `<${qualifier}cols>${body}</${qualifier}cols>` + xml.slice(sheetData.start)
}

/// Rewrites references to the edited sheet inside another sheet's formulas
/// (only tokens qualified with the edited sheet's name shift).
export function shiftCrossSheetFormulas(
  otherWorksheetXml: string,
  editedSheetName: string,
  ops: readonly StructuralOp[],
): string {
  let xml = otherWorksheetXml
  for (const op of rowColumnOps(ops)) {
    const axis: Axis = axisOf(op)
    const shift = toShift(op)
    if (!shift.swap) {
      xml = materializeSharedGroupsTheShiftBreaks(xml, editedSheetName, shift, axis, false)
    }
    const moveFormula = (formula: string) =>
      shiftFormulaText(formula, editedSheetName, shift, axis, true)
    xml = rewriteWorksheetCellFormulas(xml, moveFormula)
    xml = rewriteWorksheetHyperlinks(xml, moveFormula)
    xml = rewriteWorksheetValidations(xml, moveFormula)
    xml = rewriteWorksheetVisualReferences(xml, moveFormula)
  }
  return xml
}

function definedNameContent(inner: string) {
  const nodes = inner.split(/(<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>)/g)
  // Defined names have simple text content. Leave unknown nested markup alone.
  if (nodes.some((node, index) => index % 2 === 0 && node.includes('<'))) return undefined
  const text = nodes.map((node, index) => {
    if (index % 2 === 0) return decodeXmlText(node)
    if (node.startsWith('<![CDATA[')) return node.slice(9, -3)
    return null
  })
  return { nodes, text }
}

export function readDefinedNameText(inner: string): string | undefined {
  return definedNameContent(inner)?.text.join('')
}

/// Rewrites the workbook's own defined names while preserving their XML tags.
export function rewriteDefinedNames(
  workbookXml: string,
  rewrite: (formula: string, opening: string) => string | null,
): string {
  const parts = workbookNameParts(workbookXml)
  if (!parts?.section?.inner) return workbookXml
  const { bodyStart, section, entries } = parts
  const offset = bodyStart + section.start

  const chunks: string[] = []
  let start = 0
  for (const child of entries) {
    if (!child.inner) continue
    const content = definedNameContent(child.inner)
    if (!content) continue
    const { nodes, text } = content
    const formula = text.join('')
    const updated = rewrite(formula, child.opening)
    if (updated === formula) continue
    let element = ''
    if (updated !== null) {
      const textIndex = text.findIndex((part) => part?.trim())
      const body = nodes
        .map((node, index) => {
          if (text[index] === null) return node
          return index === textIndex ? escapeXmlText(updated) : ''
        })
        .join('')
      element = child.opening + body + child.xml.slice(child.opening.length + child.inner.length)
    }
    chunks.push(section.inner.slice(start, child.start), element)
    start = child.start + child.xml.length
  }
  if (chunks.length === 0) return workbookXml
  chunks.push(section.inner.slice(start))
  const inner = chunks.join('')
  const replacement = inner.trim()
    ? section.opening + inner + section.xml.slice(section.opening.length + section.inner.length)
    : ''
  return workbookXml.slice(0, offset) + replacement + workbookXml.slice(offset + section.xml.length)
}

/// Fully deleted print ranges disappear. References in actual named formulas
/// keep the same fail-closed deletion behavior as worksheet formulas.
export function shiftDefinedNames(
  workbookXml: string,
  editedSheetName: string,
  ops: readonly StructuralOp[],
): string {
  let xml = workbookXml
  for (const op of rowColumnOps(ops)) {
    const axis: Axis = axisOf(op)
    const shift = toShift(op)
    xml = rewriteDefinedNames(xml, (formula, opening) => {
      const name = decodeXmlText(readWorksheetTagAttribute(opening, 'name') ?? '')
      const scope = decodeXmlText(readWorksheetTagAttribute(opening, 'localSheetId') ?? '')
      if ((name === '_xlnm.Print_Area' || name === '_xlnm.Print_Titles') && /^\d+$/.test(scope)) {
        const ranges = shiftPrintRanges(formula, editedSheetName, shift, axis)
        if (ranges !== undefined) return ranges
      }
      return shiftFormulaText(formula, editedSheetName, shift, axis, true)
    })
  }
  return xml
}

export function splitPrintRangeUnion(formula: string): string[] {
  const parts: string[] = []
  let start = 0
  // A quoted sheet name can contain commas and doubled apostrophes.
  for (const match of formula.matchAll(/'(?:[^']|'')*'|,/g)) {
    if (match[0] !== ',') continue
    parts.push(formula.slice(start, match.index))
    start = match.index + 1
  }
  parts.push(formula.slice(start))
  return parts
}

/// Only a plain union of qualified ranges can lose a component safely.
function shiftPrintRanges(
  formula: string,
  sheetName: string,
  shift: Shift,
  axis: Axis,
): string | null | undefined {
  const references: { part: string; qualifier: string; token: string }[] = []
  for (const part of splitPrintRangeUnion(formula)) {
    const trimmed = part.trim()
    const [match] = trimmed.matchAll(FORMULA_REFERENCE_PATTERN)
    if (match?.[0] !== trimmed || match[1] !== '' || !match[2] || !match[3]) return undefined
    references.push({ part, qualifier: match[2], token: match[3] })
  }
  const shifted: string[] = []
  for (const { part, qualifier, token } of references) {
    if (!qualifierMatches(qualifier, sheetName)) {
      shifted.push(part)
      continue
    }
    const moved = shiftReferenceToken(token, shift, axis, true)
    if (moved === null) continue
    const tokenEnd = part.trimEnd().length
    shifted.push(part.slice(0, tokenEnd - token.length) + moved + part.slice(tokenEnd))
  }
  return shifted.length > 0 ? shifted.join(',') : null
}

/// Rewrites chart series references to the edited sheet.
export function shiftChartReferences(
  chartXml: string,
  editedSheetName: string,
  ops: readonly StructuralOp[],
): string {
  const shifts = rowColumnOps(ops).map((op) => ({ axis: axisOf(op), shift: toShift(op) }))
  if (shifts.length === 0) return chartXml
  return rewriteChartReferences(chartXml, (formula) =>
    shifts.reduce(
      (current, { axis, shift }) => shiftFormulaText(current, editedSheetName, shift, axis, true),
      formula,
    ),
  )
}

function rowColumnOps(ops: readonly StructuralOp[]): RowColumnOp[] {
  return ops.filter((op): op is RowColumnOp => 'index' in op)
}

const MARKUP_COMPATIBILITY_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
const compatibilityBranches = new Set(['AlternateContent', 'Choice', 'Fallback'])

/// Shifts drawing markers, leaving absolute anchors and opaque extensions alone.
export function shiftDrawingAnchors(drawingXml: string, ops: readonly StructuralOp[]): string {
  let xml = drawingXml
  for (const op of rowColumnOps(ops)) {
    const [element] = childElements(xml)
    if (!element) return xml
    const root = withNamespaces(element, new Map())
    if (root.local !== 'wsDr') return xml
    // The gateway also accepts fragments with the conventional implicit prefix.
    const implicitPrefix = root.namespace === undefined && root.name === 'xdr:wsDr'
    if (!implicitPrefix && root.namespace !== '' && !isDrawingNamespace(root.namespace)) return xml
    const drawing = (node: ScopedElement) =>
      node.namespace === root.namespace && (!implicitPrefix || node.name.startsWith('xdr:'))
    const shift = toShift(op)
    const axis = axisOf(op) === 'row' ? 'row' : 'col'
    const updated = rewriteAnchorBranches(root, (anchor) => {
      if (
        !drawing(anchor) ||
        (anchor.local !== 'oneCellAnchor' && anchor.local !== 'twoCellAnchor')
      ) {
        return anchor.xml
      }
      return rewriteCellAnchor(
        anchor,
        shift,
        axis,
        anchor.local === 'twoCellAnchor',
        drawing,
        drawing,
      )
    })
    if (updated !== root.xml) xml = applyPatches(xml, [patchElement(root, updated)])
  }
  return xml
}

function rewriteAnchorBranches(
  parent: ScopedElement,
  rewrite: (child: ScopedElement) => string,
): string {
  return rewriteAnchorChildren(parent, (child) =>
    child.namespace === MARKUP_COMPATIBILITY_NS && compatibilityBranches.has(child.local)
      ? rewriteAnchorBranches(child, rewrite)
      : rewrite(child),
  )
}

function rewriteAnchorChildren(
  parent: ScopedElement,
  rewrite: (child: ScopedElement) => string,
): string {
  const patches = scopedChildren(parent).flatMap((child) => {
    const updated = rewrite(child)
    return updated === child.xml ? [] : [patchElement(child, updated)]
  })
  return patches.length ? withBody(parent, applyPatches(parent.inner, patches)) : parent.xml
}

function readAnchorCoordinate(
  mark: ScopedElement | undefined,
  axis: 'row' | 'col',
  coordinate: (element: ScopedElement) => boolean,
) {
  if (!mark) return undefined
  const fields = scopedChildren(mark).filter(coordinate)
  const field = fields.find((child) => child.local === axis)
  const text = field && elementText(field.inner).trim()
  const number = Number(text)
  if (!field || !text || !/^\d+$/.test(text) || !Number.isSafeInteger(number)) return undefined
  return { mark, field, number, offset: fields.find((child) => child.local === axis + 'Off') }
}

function rewriteCellAnchor(
  anchor: ScopedElement,
  shift: Shift,
  axis: 'row' | 'col',
  paired: boolean,
  isMarker: (element: ScopedElement) => boolean,
  isCoordinate: (element: ScopedElement) => boolean,
): string {
  const marks = scopedChildren(anchor).filter(isMarker)
  const from = readAnchorCoordinate(
    marks.find((mark) => mark.local === 'from'),
    axis,
    isCoordinate,
  )
  const to = paired
    ? readAnchorCoordinate(
        marks.find((mark) => mark.local === 'to'),
        axis,
        isCoordinate,
      )
    : undefined
  const patches: XmlPatch[] = []
  const update = (coordinate: NonNullable<typeof from>, position: number, clamped: boolean) => {
    const { mark, field, number, offset } = coordinate
    const writes: XmlPatch[] = []
    if (position !== number) writes.push(patchElement(field, withBody(field, String(position))))
    const offsetText = clamped && offset ? elementText(offset.inner).trim() : ''
    if (offset && /^-?\d+$/.test(offsetText) && offsetText !== '0') {
      writes.push(patchElement(offset, withBody(offset, '0')))
    }
    if (writes.length)
      patches.push(patchElement(mark, withBody(mark, applyPatches(mark.inner, writes))))
  }
  if (shift.swap) {
    if (!from || (paired && !to)) return anchor.xml
    if (to) {
      // Move the complete pair or reject an anchor torn by the swap.
      const moved = moveRange(from.number, to.number, shift)
      if (moved) {
        update(from, moved.start, false)
        update(to, moved.end, false)
      }
    } else {
      const moved = movePosition(from.number, shift)
      if (moved !== null) update(from, moved, false)
    }
  } else {
    for (const coordinate of [from, to]) {
      if (!coordinate) continue
      const moved = moveAnchorMark(coordinate.number, shift)
      update(coordinate, moved.position, moved.clamped)
    }
  }
  return patches.length ? withBody(anchor, applyPatches(anchor.inner, patches)) : anchor.xml
}

function moveAnchorMark(
  position: number,
  shift: LinearShift,
): { position: number; clamped: boolean } {
  if (shift.deleted) {
    if (position > shift.deleted.end) return { position: position + shift.delta, clamped: false }
    if (position >= shift.deleted.start) return { position: shift.deleted.start, clamped: true }
    return { position, clamped: false }
  }
  return {
    position: position >= shift.boundary ? position + shift.delta : position,
    clamped: false,
  }
}

export interface InsertedTableColumn {
  /// 0-based sheet column of the new table column, post-shift.
  column: number
  /// tableColumn/@id assigned to the new element.
  id: number
  /// Generated unique column name written into the part.
  name: string
}

export interface TableColumnInsertion {
  /// 0-based sheet row of the table header, post-shift; null without a header.
  headerRow: number | null
  columns: InsertedTableColumn[]
}

/// Shifts a table part's ref/autoFilter/sortState ranges along the op stream.
/// Column inserts and deletes inside the table reshape its tableColumns list
/// the way Excel does; each insertion is reported through `insertions` so the
/// caller can reconcile header cells. Fail-closed cases: deleting
/// header/totals rows, deleting all data rows or all table columns, merging
/// over the table.
export function shiftTablePart(
  tableXml: string,
  ops: readonly StructuralOp[],
  insertions?: TableColumnInsertion[],
): string {
  let xml = tableXml
  const records: TableColumnInsertion[] = []
  for (const op of ops) {
    if ('start' in op || 'summaryBelow' in op) continue
    const table = parseTablePart(xml)
    if ('range' in op) {
      if (op.kind === 'merge-cells' && areasOverlap(op.range, table)) {
        throw new StructuralShiftError(`Merging cells over table "${table.name}" is not supported.`)
      }
      continue
    }
    const axis: Axis = axisOf(op)
    const shift = toShift(op)
    remapInsertionRecords(records, shift, axis)
    if (axis === 'row') assertTableRowShiftSupported(table, shift)
    else xml = reshapeTableColumns(xml, table, shift, records)
    xml = xml.replace(
      /(<(?:table|autoFilter|sortState|sortCondition)\b[^>]*?\bref=")([^"]+)(")/g,
      (full, prefix: string, ref: string, suffix: string) => {
        const moved = moveRefRange(ref, shift, axis)
        return moved === null ? full : `${prefix}${moved}${suffix}`
      },
    )
  }
  insertions?.push(...records)
  return xml
}

/// Earlier insertions recorded post-op coordinates; later ops in the same
/// batch move them along.
function remapInsertionRecords(records: TableColumnInsertion[], shift: Shift, axis: Axis): void {
  for (const record of records) {
    if (axis === 'row') {
      if (record.headerRow === null) continue
      record.headerRow = movePosition(record.headerRow, shift) ?? record.headerRow
      continue
    }
    record.columns = record.columns.flatMap((column) => {
      const moved = movePosition(column.column, shift)
      return moved === null ? [] : [{ ...column, column: moved }]
    })
  }
}

interface TableColumnElement {
  readonly start: number
  readonly end: number
  readonly id: number
  readonly name: string
}

function listTableColumns(tableXml: string): TableColumnElement[] {
  const elements: TableColumnElement[] = []
  const pattern = /<tableColumn\b[^>]*?(?:\/>|>[\s\S]*?<\/tableColumn>)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(tableXml)) !== null) {
    const open = /^<tableColumn\b[^>]*/.exec(match[0])?.[0] ?? ''
    elements.push({
      start: match.index,
      end: match.index + match[0].length,
      id: Number(/\bid="([0-9]+)"/.exec(open)?.[1] ?? '0'),
      name: decodeEntities(/\bname="([^"]*)"/.exec(open)?.[1] ?? ''),
    })
  }
  return elements
}

/// Excel semantics for column inserts/deletes overlapping the table: the ref
/// grows or shrinks (done by the caller's ref pass), new plain tableColumn
/// elements appear at the insertion point with unique "ColumnN" names, deleted
/// columns disappear with their filter criteria, and filterColumn/@colId
/// (table-relative) follows the reshaped list.
function reshapeTableColumns(
  tableXml: string,
  table: TablePartArea,
  shift: Shift,
  records: TableColumnInsertion[],
): string {
  if (shift.swap) return tableXml
  const width = table.endColumn - table.startColumn + 1
  if (shift.deleted) {
    const { start, end } = shift.deleted
    if (!spansOverlap(start, end, table.startColumn, table.endColumn)) return tableXml
    if (start <= table.startColumn && end >= table.endColumn) {
      throw new StructuralShiftError(
        `Deleting all columns of table "${table.name}" is not supported — delete the table first.`,
      )
    }
    const first = Math.max(start, table.startColumn) - table.startColumn
    const last = Math.min(end, table.endColumn) - table.startColumn
    return removeTableColumns(tableXml, table, width, first, last)
  }
  if (shift.boundary <= table.startColumn || shift.boundary > table.endColumn) return tableXml
  return insertTableColumns(tableXml, table, width, shift.boundary, shift.delta, records)
}

function tableColumnsOrAbort(
  tableXml: string,
  table: TablePartArea,
  width: number,
): TableColumnElement[] {
  const columns = listTableColumns(tableXml)
  if (columns.length !== width) {
    throw new StructuralShiftError(
      `Table "${table.name}" has ${columns.length} column entries for ${width} columns — aborted.`,
    )
  }
  return columns
}

function insertTableColumns(
  tableXml: string,
  table: TablePartArea,
  width: number,
  boundary: number,
  count: number,
  records: TableColumnInsertion[],
): string {
  const columns = tableColumnsOrAbort(tableXml, table, width)
  const position = boundary - table.startColumn
  const taken = new Set(columns.map((column) => column.name.toLowerCase()))
  let nextId = Math.max(0, ...columns.map((column) => column.id)) + 1
  let seed = 1
  const record: TableColumnInsertion = {
    headerRow: table.headerRows > 0 ? table.startRow : null,
    columns: [],
  }
  let inserted = ''
  for (let offset = 0; offset < count; offset += 1) {
    let name = `Column${seed}`
    while (taken.has(name.toLowerCase())) {
      seed += 1
      name = `Column${seed}`
    }
    taken.add(name.toLowerCase())
    inserted += `<tableColumn id="${nextId}" name="${name}"/>`
    record.columns.push({ column: boundary + offset, id: nextId, name })
    nextId += 1
  }
  records.push(record)
  const at = columns[position]!.start
  let xml = tableXml.slice(0, at) + inserted + tableXml.slice(at)
  xml = setTableColumnsCount(xml, width + count)
  return xml.replace(
    /(<filterColumn\b[^>]*?\bcolId=")([0-9]+)(")/g,
    (full, prefix: string, colId: string, suffix: string) =>
      Number(colId) >= position ? `${prefix}${Number(colId) + count}${suffix}` : full,
  )
}

function removeTableColumns(
  tableXml: string,
  table: TablePartArea,
  width: number,
  first: number,
  last: number,
): string {
  const columns = tableColumnsOrAbort(tableXml, table, width)
  const removed = last - first + 1
  let xml = tableXml.slice(0, columns[first]!.start) + tableXml.slice(columns[last]!.end)
  xml = setTableColumnsCount(xml, width - removed)
  xml = xml.replace(
    /<filterColumn\b[^>]*?\bcolId="([0-9]+)"[^>]*?(?:\/>|>[\s\S]*?<\/filterColumn>)/g,
    (full, colId: string) => {
      const id = Number(colId)
      if (id >= first && id <= last) return ''
      if (id > last) {
        return full.replace(
          /(\bcolId=")[0-9]+(")/,
          (_m, prefix: string, suffix: string) => `${prefix}${id - removed}${suffix}`,
        )
      }
      return full
    },
  )
  // Sort conditions on removed columns would keep a stale ref (the shared ref
  // pass leaves unmappable ranges alone) — drop them, and an emptied sortState.
  const deletedStart = table.startColumn + first
  const deletedEnd = table.startColumn + last
  xml = xml.replace(/<sortCondition\b[^>]*?\bref="([^"]+)"[^>]*?\/>/g, (full, ref: string) => {
    const parts = ref.split(':')
    const startRef = parseA1(parts[0] ?? '')
    const endRef = parseA1(parts[1] ?? parts[0] ?? '')
    if (!startRef || !endRef) return full
    return startRef.column >= deletedStart && endRef.column <= deletedEnd ? '' : full
  })
  return xml.replace(/<sortState\b[^>]*>\s*<\/sortState>/g, '')
}

function setTableColumnsCount(tableXml: string, count: number): string {
  return tableXml.replace(
    /(<tableColumns\b[^>]*?\bcount=")[0-9]+(")/,
    (_m, prefix: string, suffix: string) => `${prefix}${count}${suffix}`,
  )
}

interface TablePartArea extends CellArea {
  readonly name: string
  readonly headerRows: number
  readonly totalsRows: number
}

function parseTablePart(tableXml: string): TablePartArea {
  const open = /<table\b[^>]*>/.exec(tableXml)?.[0]
  const ref = open === undefined ? undefined : /\bref="([^"]+)"/.exec(open)?.[1]
  const [startRef, endRef] = (ref ?? '').split(':')
  const start = parseA1(startRef ?? '')
  const end = parseA1(endRef ?? startRef ?? '')
  if (!open || !start || !end) {
    throw new StructuralShiftError('An Excel table part has no readable ref — aborted.')
  }
  return {
    name: /\bname="([^"]*)"/.exec(open)?.[1] ?? 'Table',
    startRow: start.row,
    endRow: end.row,
    startColumn: start.column,
    endColumn: end.column,
    headerRows: Number(/\bheaderRowCount="([0-9]+)"/.exec(open)?.[1] ?? '1'),
    totalsRows: Number(/\btotalsRowCount="([0-9]+)"/.exec(open)?.[1] ?? '0'),
  }
}

function spansOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd
}

function areasOverlap(a: CellArea, b: CellArea): boolean {
  return (
    spansOverlap(a.startRow, a.endRow, b.startRow, b.endRow) &&
    spansOverlap(a.startColumn, a.endColumn, b.startColumn, b.endColumn)
  )
}

function assertTableRowShiftSupported(table: TablePartArea, shift: Shift): void {
  if (shift.swap) {
    assertTableRowMoveSupported(table, shift.swap)
    return
  }
  if (!shift.deleted) return
  const { start, end } = shift.deleted
  if (
    table.headerRows > 0 &&
    spansOverlap(start, end, table.startRow, table.startRow + table.headerRows - 1)
  ) {
    throw new StructuralShiftError(
      `Deleting the header row of table "${table.name}" is not supported.`,
    )
  }
  if (
    table.totalsRows > 0 &&
    spansOverlap(start, end, table.endRow - table.totalsRows + 1, table.endRow)
  ) {
    throw new StructuralShiftError(
      `Deleting the totals row of table "${table.name}" is not supported.`,
    )
  }
  const moved = moveRange(table.startRow, table.endRow, shift)
  const dataRows =
    moved === null ? 0 : moved.end - moved.start + 1 - table.headerRows - table.totalsRows
  if (dataRows < 1) {
    throw new StructuralShiftError(
      `Deleting these rows would leave table "${table.name}" without data rows — not supported.`,
    )
  }
}

/// Whole-table relocation (table fully inside one swapped block) and data-row
/// reorders inside the table are fine; a move that would relocate the header
/// or totals row relative to the data fails closed. Boundary tears are left
/// to moveRange on the table ref.
function assertTableRowMoveSupported(table: TablePartArea, swap: BlockSwap['swap']): void {
  const within = (span: Span): boolean => table.startRow >= span.start && table.endRow <= span.end
  if (within(swap.first) || within(swap.second)) return
  const overlapsEnvelope = (start: number, end: number): boolean =>
    spansOverlap(start, end, swap.first.start, swap.second.end)
  if (!overlapsEnvelope(table.startRow, table.endRow)) return
  if (
    table.headerRows > 0 &&
    overlapsEnvelope(table.startRow, table.startRow + table.headerRows - 1)
  ) {
    throw new StructuralShiftError(
      `Moving the header row of table "${table.name}" is not supported.`,
    )
  }
  if (table.totalsRows > 0 && overlapsEnvelope(table.endRow - table.totalsRows + 1, table.endRow)) {
    throw new StructuralShiftError(
      `Moving the totals row of table "${table.name}" is not supported.`,
    )
  }
}

type Axis = 'row' | 'column'

interface Span {
  readonly start: number
  readonly end: number
}

interface LinearShift {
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
interface BlockSwap {
  readonly swap: { readonly first: Span; readonly second: Span }
}

type Shift = LinearShift | BlockSwap

function axisOf(op: RowColumnOp): Axis {
  return op.kind === 'insert-cols' || op.kind === 'remove-cols' ? 'column' : 'row'
}

function toShift(op: RowColumnOp): Shift {
  if (op.kind === 'move-rows') {
    if (op.before >= op.index && op.before <= op.index + op.count) {
      throw new StructuralShiftError('A row move has a target inside the moved block — aborted.')
    }
    return op.before > op.index
      ? {
          swap: {
            first: { start: op.index, end: op.index + op.count - 1 },
            second: { start: op.index + op.count, end: op.before - 1 },
          },
        }
      : {
          swap: {
            first: { start: op.before, end: op.index - 1 },
            second: { start: op.index, end: op.index + op.count - 1 },
          },
        }
  }
  if (op.kind === 'insert-rows' || op.kind === 'insert-cols') {
    return { boundary: op.index, delta: op.count, deleted: null }
  }
  return {
    boundary: op.index,
    delta: -op.count,
    deleted: { start: op.index, end: op.index + op.count - 1 },
  }
}

function materializeSharedGroupsTheShiftBreaks(
  xml: string,
  shiftedSheetName: string,
  shift: LinearShift,
  axis: Axis,
  cellsMove: boolean,
): string {
  const along = (cell: SharedFormulaCell) => (axis === 'row' ? cell.row : cell.column)
  const moved = (cell: SharedFormulaCell) =>
    cellsMove ? movePosition(along(cell), shift) : along(cell)
  const maximum = (axis === 'row' ? MAX_GRID_ROWS : MAX_GRID_COLUMNS) - 1
  return materializeSharedFormulaGroups(
    xml,
    ({ anchor, formula, followers }) => {
      const anchorTo = moved(anchor)
      if (anchorTo === null) return true
      const references = axisReferences(formula, shiftedSheetName, axis, !cellsMove)
      return followers.some((follower) => {
        const to = moved(follower)
        if (to === null) return false
        const offset = along(follower) - along(anchor)
        const movedOffset = to - anchorTo
        return !references.every((reference) => {
          const start = reference.start + (reference.startRelative ? offset : 0)
          const end = reference.end + (reference.endRelative ? offset : 0)
          if (start < 0 || start > maximum || end < 0 || end > maximum) return false
          if (!reference.range) {
            const place = (position: number) =>
              reference.shifts ? movePosition(position, shift) : position
            const before = place(reference.start)
            const after = place(start)
            return before !== null && after === before + (reference.startRelative ? movedOffset : 0)
          }
          const span = (first: number, last: number) =>
            reference.shifts ? moveRange(first, last, shift) : { start: first, end: last }
          const before = span(reference.start, reference.end)
          const after = span(start, end)
          return (
            before !== null &&
            after !== null &&
            after.start === before.start + (reference.startRelative ? movedOffset : 0) &&
            after.end === before.end + (reference.endRelative ? movedOffset : 0)
          )
        })
      })
    },
    (cell) => moved(cell) === null,
    'throw',
  )
}

interface AxisReference {
  readonly shifts: boolean
  readonly range: boolean
  readonly start: number
  readonly startRelative: boolean
  readonly end: number
  readonly endRelative: boolean
}

function axisReferences(
  formula: string,
  sheetName: string,
  axis: Axis,
  qualifiedOnly: boolean,
): AxisReference[] {
  const references: AxisReference[] = []
  for (const { code } of formulaCodeSegments(formula)) {
    for (const match of code.matchAll(FORMULA_REFERENCE_PATTERN)) {
      const qualifier = match[2]
      if (isCellLikeDefinedName(match[3] ?? '')) continue
      const parts = (match[3] ?? '').toUpperCase().split(':').map((part) => axisOrdinal(part, axis))
      const first = parts[0]
      const last = parts[parts.length - 1]
      if (!first || !last) continue
      references.push({
        shifts:
          match[1] !== ']' &&
          (qualifier === undefined ? !qualifiedOnly : qualifierMatches(qualifier, sheetName)),
        range: parts.length > 1,
        start: first.value,
        startRelative: first.relative,
        end: last.value,
        endRelative: last.relative,
      })
    }
  }
  return references
}

function axisOrdinal(part: string, axis: Axis): { value: number; relative: boolean } | null {
  const cell = /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)$/.exec(part)
  if (cell) {
    return axis === 'row'
      ? { value: Number(cell[4]) - 1, relative: cell[3] !== '$' }
      : { value: lettersToColumn(cell[2] ?? 'A'), relative: cell[1] !== '$' }
  }
  const column = /^(\$?)([A-Z]{1,3})$/.exec(part)
  if (column) {
    return axis === 'column'
      ? { value: lettersToColumn(column[2] ?? 'A'), relative: column[1] !== '$' }
      : null
  }
  const row = /^(\$?)([0-9]+)$/.exec(part)
  if (row) return axis === 'row' ? { value: Number(row[2]) - 1, relative: row[1] !== '$' } : null
  return null
}

export interface SharedFormulaCell {
  readonly row: number
  readonly column: number
}

export interface SharedFormulaGroup {
  readonly anchor: SharedFormulaCell
  readonly formula: string
  readonly followers: readonly SharedFormulaCell[]
}

export function hasSharedFormula(xml: string): boolean {
  return /\bt\s*=\s*(?:"shared"|'shared')/.test(xml)
}

/** SpreadsheetML identifies shared groups by an unsigned 32-bit integer. */
export function sharedFormulaIndex(value: string | undefined): number | undefined {
  if (value === undefined || !/^\+?\d+$/.test(value)) return undefined
  const index = Number(value)
  return index <= 0xffff_ffff ? index : undefined
}

export function materializeSharedFormulaGroups(
  xml: string,
  breaks: (group: SharedFormulaGroup) => boolean,
  keeps: (cell: SharedFormulaCell) => boolean,
  untranslatable: 'cached-value' | 'throw',
): string {
  if (!hasSharedFormula(xml)) return xml
  interface Fragment extends SharedFormulaCell {
    start: number
    end: number
    formula: ScopedElement
    si: number
    isAnchor: boolean
  }
  const data = worksheetData(xml)
  if (!data) return xml
  const dataStart = data.start + data.opening.length
  const fragments: Fragment[] = []
  for (const { row } of worksheetRowPositions(data)) {
    if (!hasSharedFormula(row.inner)) continue
    const rowStart = dataStart + row.start + row.opening.length
    for (const cell of scopedChildren(row)) {
      if (!isElement(cell, 'c', row.namespace)) continue
      const formula = cellFormula(cell)
      if (formula?.attributes.get('t') !== 'shared') continue
      const si = sharedFormulaIndex(formula.attributes.get('si'))
      const position = parseGridCellAddress(cell.attributes.get('r') ?? '')
      if (si === undefined || !position) continue
      const start = rowStart + cell.start + cell.opening.length + formula.start
      fragments.push({
        ...position,
        start,
        end: start + formula.xml.length,
        formula,
        si,
        isAnchor: formula.attributes.has('ref'),
      })
    }
  }
  const groups = new Map<number, { anchor: Fragment; followers: Fragment[] }>()
  for (const fragment of fragments) {
    if (fragment.isAnchor && elementText(fragment.formula.inner).trim() !== '') {
      groups.set(fragment.si, { anchor: fragment, followers: [] })
    }
  }
  for (const fragment of fragments) {
    if (!fragment.isAnchor && elementText(fragment.formula.inner).trim() === '') {
      groups.get(fragment.si)?.followers.push(fragment)
    }
  }
  const broken = new Map<number, string>()
  for (const [si, { anchor, followers }] of groups) {
    const formula = elementText(anchor.formula.inner)
    if (breaks({ anchor, formula, followers })) broken.set(si, formula)
  }
  if (broken.size === 0) return xml
  const parts: string[] = []
  let cursor = 0
  for (const fragment of fragments) {
    const group = groups.get(fragment.si)
    const formula = broken.get(fragment.si)
    if (group === undefined || formula === undefined || keeps(fragment)) continue
    let replacement: string
    if (fragment === group.anchor) {
      replacement = plainFormula(fragment.formula, fragment.formula.inner)
    } else if (!fragment.isAnchor && elementText(fragment.formula.inner).trim() === '') {
      const translated = translateSharedFormula(
        formula,
        fragment.row - group.anchor.row,
        fragment.column - group.anchor.column,
      )
      if (translated === null && untranslatable === 'throw') {
        throw new StructuralShiftError(
          `The shared formula in ${columnToLetters(fragment.column)}${fragment.row + 1} ` +
            'would reference cells outside the sheet — aborted.',
        )
      }
      replacement =
        translated === null ? '' : plainFormula(fragment.formula, escapeXmlText(translated))
    } else {
      continue
    }
    parts.push(xml.slice(cursor, fragment.start), replacement)
    cursor = fragment.end
  }
  if (parts.length === 0) return xml
  parts.push(xml.slice(cursor))
  return parts.join('')
}

function plainFormula(formula: ScopedElement, body: string): string {
  const attributes = formula.opening.slice(
    formula.name.length + 1,
    formula.opening.endsWith('/>') ? -2 : -1,
  )
  const retained = omitWorksheetTagAttributes(attributes, ['t', 'ref', 'si']).trimEnd()
  return `<${formula.name}${retained}>${body}</${formula.name}>`
}

/// Shifts a single 0-based position; null means it was deleted.
function movePosition(position: number, shift: Shift): number | null {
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
function moveRange(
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

function transformSheetRows(xml: string, sheetName: string, shift: Shift): string {
  const data = worksheetData(xml)
  if (!data) return xml
  const patches: XmlPatch[] = []
  const reordered: { index: number; text: string }[] = []
  for (const { row, rowNumber } of worksheetRowPositions(data)) {
    const moved = movePosition(rowNumber - 1, shift)
    if (moved === null) {
      patches.push(patchElement(row, ''))
      continue
    }
    const newNumber = moved + 1
    const rowMoved = newNumber !== rowNumber
    let updated = row.xml
    if (rowMoved || FORMULA_TAG.test(row.inner)) {
      updated = rewriteRowCells(row, rowCells(row), (cell) => {
        const address = cell.attributes.get('r')
        const movedAddress = rowMoved
          ? address?.replace(/^([A-Z]{1,3})[0-9]+$/, (_match, column) => column + newNumber)
          : address
        return moveCell(cell, address, movedAddress, sheetName, shift, 'row')
      })
      if (rowMoved) {
        updated =
          updateWorksheetTagAttribute(row.opening, 'r', String(newNumber)) +
          updated.slice(row.opening.length)
      }
    }
    if (shift.swap) {
      reordered.push({ index: newNumber, text: updated })
      patches.push(patchElement(row, ''))
    } else if (updated !== row.xml) {
      patches.push(patchElement(row, updated))
    }
  }
  if (shift.swap) {
    const leftover = replaceInOrder(data.inner, patches)
    if (leftover.trim()) {
      throw new StructuralShiftError('sheetData holds content other than rows — move aborted.')
    }
    const body = reordered
      .sort((a, b) => a.index - b.index)
      .map(({ text }) => text)
      .join('')
    return applyPatches(xml, [patchElement(data, withBody(data, body))])
  }
  return replaceGridRows(xml, data, patches)
}

// Rewrite each affected row once. Keep wide formula-free rows to the left of
// the edit untouched, including their still-valid span hints.
function transformColumnOperation(xml: string, sheetName: string, shift: Shift): string {
  const boundary = shift.swap ? undefined : shift.deleted?.start ?? shift.boundary
  if (boundary !== undefined && worksheetGridBeforeColumn(xml, boundary)) return xml
  const children = worksheetChildren(xml)
  const data = children.find((child) => child.local === 'sheetData')
  const columns = children.find((child) => child.local === 'cols')
  const worksheetPatches: XmlPatch[] = []
  if (columns) {
    const moved = transformColDefinitions(columns, shift)
    if (moved !== columns.xml) worksheetPatches.push(patchElement(columns, moved))
  }
  if (!data) return applyPatches(xml, worksheetPatches)
  const patches: XmlPatch[] = []
  for (const { row } of worksheetRowPositions(data)) {
    if (boundary !== undefined && canonicalRowBeforeColumn(row.inner, boundary))
      continue
    const cells = rowCells(row)
    const updated = rewriteRowCells(row, cells, (cell) => {
      const address = cell.attributes.get('r')
      const parts = /^([A-Z]{1,3})([0-9]+)$/.exec(address ?? '')
      if (!parts) return moveCell(cell, address, address, sheetName, shift, 'column')
      const column = lettersToColumn(parts[1]!)
      const moved = movePosition(column, shift)
      if (moved === null) return ''
      const movedAddress = moved === column ? address : columnToLetters(moved) + parts[2]
      return moveCell(cell, address, movedAddress, sheetName, shift, 'column')
    })
    if (updated === row.xml) continue
    const opening = omitWorksheetTagAttributes(row.opening, ['spans'])
    patches.push(patchElement(row, opening + updated.slice(row.opening.length)))
  }
  if (patches.length) {
    worksheetPatches.push(patchElement(data, withBody(data, replaceInOrder(data.inner, patches))))
  }
  return applyPatches(xml, worksheetPatches)
}

function worksheetGridBeforeColumn(xml: string, boundary: number): boolean {
  if (FORMULA_TAG.test(xml) || /<(?:[^\s<>/:]+:)?col(?=[\s/>])/.test(xml)) return false
  let address = xml.indexOf(' r="')
  while (address !== -1) {
    let column = 0
    for (let index = address + 4; index < xml.length; index += 1) {
      const code = xml.charCodeAt(index)
      if (code < 65 || code > 90) break
      column = column * 26 + code - 64
      if (column > boundary) return false
    }
    address = xml.indexOf(' r="', address + 4)
  }
  // Every real cell must have been covered by the address scan above.
  // Namesakes in an extension can only make this check more conservative.
  return !/<(?:[^\s<>/:]+:)?c(?=[\s/>])(?! r="[A-Z]{1,3}[0-9]+")/.test(xml)
}

// Only skip a row when its entire body consists of simple value cells to
// the left of the shift. Formulas, aliases, and richer markup fall through.
const SIMPLE_VALUE_CELL =
  /\s*<c r="([A-Z]{1,3})[1-9][0-9]*"(?: s="[0-9]+")?(?: t="[A-Za-z]+")?(?:\/>|><v>[^<]*<\/v><\/c>)/y

function canonicalRowBeforeColumn(body: string, boundary: number): boolean {
  let end = 0
  SIMPLE_VALUE_CELL.lastIndex = 0
  while (end < body.length) {
    const matched = SIMPLE_VALUE_CELL.exec(body)
    if (!matched) return body.slice(end).trim() === ''
    if (lettersToColumn(matched[1]!) >= boundary) return false
    end = SIMPLE_VALUE_CELL.lastIndex
  }
  return true
}

function moveCell(
  cell: ScopedElement,
  address: string | undefined,
  movedAddress: string | undefined,
  sheetName: string,
  shift: Shift,
  axis: Axis,
): string {
  const formula = cellFormula(cell)
  const updated = formula
    ? rewriteCellFormulaMarkup(cell, formula, shiftCellFormula(formula, sheetName, shift, axis))
    : cell.xml
  return movedAddress === undefined || movedAddress === address
    ? updated
    : updateWorksheetTagAttribute(cell.opening, 'r', movedAddress) +
        updated.slice(cell.opening.length)
}

function transformColDefinitions(section: ScopedElement, shift: Shift): string {
  const patches: XmlPatch[] = []
  for (const col of scopedChildren(section)) {
    if (!isElement(col, 'col', section.namespace)) continue
    const min = readPositiveInteger(col.attributes.get('min'))
    const max = readPositiveInteger(col.attributes.get('max'))
    if (min === undefined || max === undefined) continue
    const moved = moveRange(min - 1, max - 1, shift)
    if (moved === null) {
      patches.push(patchElement(col, ''))
      continue
    }
    if (moved.start === min - 1 && moved.end === max - 1) continue
    const opening = updateWorksheetTagAttribute(
      updateWorksheetTagAttribute(col.opening, 'min', String(moved.start + 1)),
      'max',
      String(moved.end + 1),
    )
    patches.push(patchElement(col, opening + col.xml.slice(col.opening.length)))
  }
  if (!patches.length) return section.xml
  const body = replaceInOrder(section.inner, patches)
  return body.trim() ? withBody(section, body) : ''
}

const FORMULA_TAG = /<(?:[^\s<>/:]+:)?f(?=[\s/>])/

function rowCells(row: ScopedElement): ScopedElement[] {
  return scopedChildren(row).filter((cell) => isElement(cell, 'c', row.namespace))
}

function cellFormula(cell: ScopedElement): ScopedElement | undefined {
  if (!FORMULA_TAG.test(cell.inner)) return undefined
  return scopedChildren(cell).find((child) => isElement(child, 'f', cell.namespace))
}

function rewriteCellFormulaMarkup(
  cell: ScopedElement,
  formula: ScopedElement,
  updated: string,
): string {
  if (updated === formula.xml) return cell.xml
  return withBody(
    cell,
    cell.inner.slice(0, formula.start) +
      updated +
      cell.inner.slice(formula.start + formula.xml.length),
  )
}

function rewriteRowCells(
  row: ScopedElement,
  cells: ScopedElement[],
  rewrite: (cell: ScopedElement) => string,
): string {
  const patches: XmlPatch[] = []
  for (const cell of cells) {
    const updated = rewrite(cell)
    if (updated !== cell.xml) patches.push(patchElement(cell, updated))
  }
  return patches.length ? withBody(row, replaceInOrder(row.inner, patches)) : row.xml
}

function replaceInOrder(xml: string, patches: XmlPatch[]): string {
  const parts: string[] = []
  let cursor = 0
  for (const patch of patches) {
    parts.push(xml.slice(cursor, patch.start), patch.xml)
    cursor = patch.start + patch.length
  }
  return parts.join('') + xml.slice(cursor)
}

function replaceGridRows(xml: string, data: ScopedElement, patches: XmlPatch[]): string {
  if (!patches.length) return xml
  return applyPatches(xml, [
    patchElement(data, withBody(data, replaceInOrder(data.inner, patches))),
  ])
}

export function rewriteWorksheetCellFormulas(
  xml: string,
  rewrite: (formula: string) => string,
): string {
  if (!FORMULA_TAG.test(xml)) return xml
  const data = worksheetData(xml)
  if (!data) return xml
  const patches: XmlPatch[] = []
  for (const { row } of worksheetRowPositions(data)) {
    if (!FORMULA_TAG.test(row.inner)) continue
    const updated = rewriteRowCells(row, rowCells(row), (cell) => {
      const formula = cellFormula(cell)
      if (!formula?.inner) return cell.xml
      const text = elementText(formula.inner)
      const moved = rewrite(text)
      return moved === text
        ? cell.xml
        : rewriteCellFormulaMarkup(cell, formula, withBody(formula, escapeXmlText(moved)))
    })
    if (updated !== row.xml) patches.push(patchElement(row, updated))
  }
  return replaceGridRows(xml, data, patches)
}

function shiftCellFormula(
  formula: ScopedElement,
  sheetName: string,
  shift: Shift,
  axis: Axis,
): string {
  if (formula.xml === formula.opening) return formula.xml
  const text = elementText(formula.inner)
  const rewritten = shiftFormulaText(text, sheetName, shift, axis)
  const body =
    rewritten === text && /<!\[CDATA\[|<!--/.test(formula.inner)
      ? formula.xml
      : withBody(formula, escapeXmlText(rewritten))
  const ref = formula.attributes.get('ref')
  if (ref === undefined) return body
  // Only wholesale moves of a shared or array anchor are safe.
  if (shift.swap && axis === 'row') assertSwapKeepsAnchorIntact(ref, shift.swap)
  const moved = moveRefRange(ref, shift, axis)
  if (moved === null) {
    throw new StructuralShiftError('Deletion would remove a shared formula anchor — aborted.')
  }
  return moved === ref
    ? body
    : updateWorksheetTagAttribute(formula.opening, 'ref', escapeXmlAttribute(moved)) +
        body.slice(formula.opening.length)
}

function transformWorksheetAutoFilters(xml: string, shift: Shift, axis: Axis): string {
  if (!xml.includes('autoFilter')) return xml
  const filter = worksheetChildren(xml).find((child) => child.local === 'autoFilter')
  if (!filter) return xml
  const replacement = shiftAutoFilterCriteria(filter, shift, axis)
  return replacement === filter.xml ? xml : applyPatches(xml, [patchElement(filter, replacement)])
}

function rewriteRangeSection(
  element: ScopedElement,
  entryName: string,
  rewriteOpening: (opening: string) => string | null,
): string {
  let body = element.inner
  const children = scopedChildren(element).filter(child => isElement(child, entryName, element.namespace))
  for (const child of children.reverse()) {
    const opening = rewriteOpening(child.opening)
    if (opening === child.opening) continue
    const replacement = opening === null ? '' : opening + child.xml.slice(child.opening.length)
    body = body.slice(0, child.start) + replacement + body.slice(child.start + child.xml.length)
  }
  if (body === element.inner) return element.xml
  if (!body.trim()) return ''
  return withBody(element, body)
}

export function rewriteWorksheetHyperlinks(
  xml: string,
  rewriteLocation: (location: string, ref: string | undefined) => string | null,
  rewriteReference?: (ref: string) => string | null,
): string {
  if (!xml.includes('hyperlinks')) return xml
  const section = worksheetChildren(xml).find((child) => child.local === 'hyperlinks')
  if (!section) return xml
  const root = readRootStartTag(xml)
  let body = section.inner
  for (const link of scopedChildren(section).reverse()) {
    if (!isElement(link, 'hyperlink', section.namespace)) continue
    const ref = link.attributes.get('ref')
    const nextRef = ref && rewriteReference ? rewriteReference(ref) : ref
    const location = link.attributes.get('location')
    const external = readRelationshipId(link.opening, section.opening, root) !== undefined
    const nextLocation = nextRef !== null && location !== undefined && !external
      ? rewriteLocation(location, nextRef)
      : location
    let replacement = link.xml
    if (nextRef === null || nextLocation === null) {
      replacement = ''
    } else {
      let opening = link.opening
      if (nextRef !== undefined && nextRef !== ref) {
        opening = updateWorksheetTagAttribute(opening, 'ref', escapeXmlAttribute(nextRef))
      }
      if (nextLocation !== undefined && nextLocation !== location) {
        opening = updateWorksheetTagAttribute(opening, 'location', escapeXmlAttribute(nextLocation))
      }
      replacement = opening + link.xml.slice(link.opening.length)
    }
    if (replacement !== link.xml) {
      body = body.slice(0, link.start) + replacement + body.slice(link.start + link.xml.length)
    }
  }
  if (body === section.inner) return xml
  const replacement = body.trim() ? withBody(section, body) : ''
  return applyPatches(xml, [patchElement(section, replacement)])
}

function rewriteRangeAttribute(
  opening: string,
  name: string,
  rewrite: (ref: string) => string | null,
): string | null {
  const raw = readWorksheetTagAttribute(opening, name)
  if (!raw) return opening
  const ref = decodeEntities(raw)
  const moved = rewrite(ref)
  if (moved === null) return null
  return moved === ref
    ? opening
    : updateWorksheetTagAttribute(opening, name, escapeXmlAttribute(moved))
}

function shiftSqref(sqref: string, moveRef: (ref: string) => string | null): string | null {
  const refs = sqref.trim().split(/\s+/).filter(Boolean)
  const moved = refs.flatMap((ref) => moveRef(ref) ?? [])
  if (!moved.length) return null
  return refs.length === moved.length && refs.every((ref, index) => ref === moved[index])
    ? sqref
    : moved.join(' ')
}

function shiftProtectedRanges(xml: string, moveRef: (ref: string) => string | null): string {
  if (!xml.includes('protectedRanges')) return xml
  const ranges = worksheetChildren(xml).find(child => child.local === 'protectedRanges')
  if (!ranges) return xml
  const moved = rewriteRangeSection(ranges, 'protectedRange', opening =>
    rewriteRangeAttribute(opening, 'sqref', sqref => shiftSqref(sqref, moveRef)),
  )
  return moved === ranges.xml ? xml : applyPatches(xml, [patchElement(ranges, moved)])
}

function shiftWorksheetPrintLayout(xml: string, shift: Shift, axis: Axis): string {
  if (!/dimension|rowBreaks|colBreaks/.test(xml)) return xml
  const children = worksheetChildren(xml)
  const patches: XmlPatch[] = []
  const dimension = children.find((child) => child.local === 'dimension')
  const ref = dimension?.attributes.get('ref')
  if (dimension && ref !== undefined) {
    const moved = moveRefRange(ref, shift, axis)
    if (moved !== ref) {
      const replacement = moved === null
        ? ''
        : updateWorksheetTagAttribute(dimension.opening, 'ref', moved) +
          dimension.xml.slice(dimension.opening.length)
      patches.push(patchElement(dimension, replacement))
    }
  }

  for (const name of ['rowBreaks', 'colBreaks']) {
    const block = children.find((child) => child.local === name)
    if (!block) continue
    const rows = name === 'rowBreaks'
    const replacement = shiftPageBreaks(
      block,
      shift,
      axis === (rows ? 'row' : 'column'),
      rows ? MAX_GRID_ROWS : MAX_GRID_COLUMNS,
      rows ? MAX_GRID_COLUMNS : MAX_GRID_ROWS,
    )
    if (replacement !== block.xml) patches.push(patchElement(block, replacement))
  }
  return applyPatches(xml, patches)
}

function shiftPageBreaks(
  block: ScopedElement,
  shift: Shift,
  alongAxis: boolean,
  axisLength: number,
  acrossLength: number,
): string {
  let body = block.inner
  let count = 0
  let manual = 0
  for (const child of scopedChildren(block).reverse()) {
    if (!isElement(child, 'brk', block.namespace)) continue
    const opening = shiftBreakOpening(child, shift, alongAxis, axisLength, acrossLength)
    if (opening !== null) {
      count += 1
      const flag = child.attributes.get('man')
      if (flag === '1' || flag === 'true') manual += 1
    }
    if (opening !== child.opening) {
      const replacement = opening === null ? '' : opening + child.xml.slice(child.opening.length)
      body = body.slice(0, child.start) + replacement + body.slice(child.start + child.xml.length)
    }
  }
  if (body === block.inner) return block.xml
  let replacement = ''
  if (count > 0 || body.trim() !== '') {
    const countTag = updateWorksheetTagAttribute(block.opening, 'count', String(count))
    const opening = updateWorksheetTagAttribute(countTag, 'manualBreakCount', String(manual))
    replacement = opening + body + block.xml.slice(block.opening.length + block.inner.length)
  }
  return replacement
}

function shiftBreakOpening(
  element: ScopedElement,
  shift: Shift,
  alongAxis: boolean,
  axisLength: number,
  acrossLength: number,
): string | null {
  let opening = element.opening
  const number = (name: string, fallback: number) => {
    const raw = element.attributes.get(name)
    return raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN
  }
  // Break ids are zero-based positions before a row or column.
  if (alongAxis) {
    const id = number('id', NaN)
    if (!Number.isSafeInteger(id) || id >= axisLength) return opening
    const moved = movePosition(id, shift)
    if (moved === id) return opening
    return moved === null || moved <= 0 || moved >= axisLength
      ? null
      : updateWorksheetTagAttribute(opening, 'id', String(moved))
  }
  // A full-width/height break always spans the grid. A partial span can be
  // resized on inserts and deletes, while a row move can leave it disjoint.
  const start = number('min', 0)
  const end = number('max', acrossLength - 1)
  if (
    shift.swap ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    end >= acrossLength ||
    (start === 0 && end === acrossLength - 1)
  )
    return opening
  const moved = moveRange(start, end, shift)
  if (!moved || moved.start >= acrossLength) return null
  const tail = Math.min(acrossLength - 1, moved.end)
  if (moved.start !== start)
    opening = updateWorksheetTagAttribute(opening, 'min', String(moved.start))
  if (tail !== end) opening = updateWorksheetTagAttribute(opening, 'max', String(tail))
  return opening
}

function shiftAutoFilterCriteria(filter: ScopedElement, shift: Shift, axis: Axis): string {
  const ref = filter.attributes.get('ref')
  if (!ref) return filter.xml
  const moveRef = (value: string) => moveRefRange(value, shift, axis)
  const movedRef = moveRef(ref)
  if (movedRef === null) return filter.xml
  const opening =
    movedRef === ref
      ? filter.opening
      : updateWorksheetTagAttribute(filter.opening, 'ref', escapeXmlAttribute(movedRef))
  const closing = filter.xml.slice(filter.opening.length + filter.inner.length)

  const from = refFirstColumn(ref)
  const to = refFirstColumn(movedRef)
  if (from === null || to === null) return opening + filter.inner + closing
  let body = filter.inner
  for (const child of scopedChildren(filter).reverse()) {
    if (child.namespace !== filter.namespace) continue
    let replacement: string
    if (child.local === 'filterColumn' && axis === 'column') {
      const id = child.attributes.get('colId')
      if (id === undefined || !/^[0-9]+$/.test(id)) continue
      const colId = Number(id)
      const column = movePosition(from + colId, shift)
      if (column !== null && column - to === colId) continue
      replacement =
        column === null
          ? ''
          : updateWorksheetTagAttribute(child.opening, 'colId', String(column - to)) +
            child.xml.slice(child.opening.length)
    } else if (child.local === 'sortState') {
      replacement =
        child.xml !== child.opening && !child.inner.trim()
          ? ''
          : rewriteRangeSection(child, 'sortCondition', (tag) =>
              rewriteRangeAttribute(tag, 'ref', moveRef),
            )
      if (replacement) {
        const sortOpening = rewriteRangeAttribute(child.opening, 'ref', moveRef) ?? child.opening
        replacement = sortOpening + replacement.slice(child.opening.length)
      }
    } else {
      continue
    }
    body = body.slice(0, child.start) + replacement + body.slice(child.start + child.xml.length)
  }
  return opening + body + closing
}

function refFirstColumn(ref: string): number | null {
  return parseA1(ref.split(':')[0] ?? '')?.column ?? null
}

function assertSwapKeepsAnchorIntact(ref: string, swap: BlockSwap['swap']): void {
  const parts = ref.split(':')
  const start = parseA1(parts[0] ?? '')
  const end = parseA1(parts[1] ?? parts[0] ?? '')
  if (!start || !end) return
  const outside = end.row < swap.first.start || start.row > swap.second.end
  const insideFirst = start.row >= swap.first.start && end.row <= swap.first.end
  const insideSecond = start.row >= swap.second.start && end.row <= swap.second.end
  if (outside || insideFirst || insideSecond) return
  throw new StructuralShiftError(
    'A shared formula anchor overlaps the moved rows — the move cannot be saved.',
  )
}

function moveRefRange(ref: string, shift: Shift, axis: Axis): string | null {
  const parts = ref.split(':')
  const start = parseA1(parts[0] ?? '')
  if (!start) return ref
  if (parts.length === 1) {
    const moved = movePosition(axis === 'row' ? start.row : start.column, shift)
    if (moved === null) return null
    return axis === 'row'
      ? `${columnToLetters(start.column)}${moved + 1}`
      : `${columnToLetters(moved)}${start.row + 1}`
  }
  const end = parseA1(parts[1] ?? '')
  if (!end) return ref
  const moved = moveArea(
    { startRow: start.row, endRow: end.row, startColumn: start.column, endColumn: end.column },
    shift,
    axis,
  )
  if (moved === null) return null
  return `${columnToLetters(moved.startColumn)}${moved.startRow + 1}:${columnToLetters(moved.endColumn)}${moved.endRow + 1}`
}

function moveArea(area: CellArea, shift: Shift, axis: Axis): CellArea | null {
  const moved =
    axis === 'row'
      ? moveRange(area.startRow, area.endRow, shift)
      : moveRange(area.startColumn, area.endColumn, shift)
  if (moved === null) return null
  return axis === 'row'
    ? { ...area, startRow: moved.start, endRow: moved.end }
    : { ...area, startColumn: moved.start, endColumn: moved.end }
}

export function findPivotTableLocation(xml: string): ScopedElement | undefined {
  const root = spreadsheetPartRoot(xml)
  if (root?.local !== 'pivotTableDefinition') return undefined
  const location = scopedChildren(root).find((child) =>
    isElement(child, 'location', root.namespace),
  )
  return location && { ...location, start: root.start + root.opening.length + location.start }
}

/// A pivot body and its report filters can move together as one block. The
/// layout offsets and item records are relative to the body and cannot
/// describe cells that were deleted, rearranged, or pulled apart.
export function shiftPivotTablePart(xml: string, ops: readonly StructuralOp[]): string {
  const location = findPivotTableLocation(xml)
  const reference = location?.attributes.get('ref')
  if (!location || reference === undefined) {
    throw new StructuralShiftError('A pivot table has no output reference.')
  }
  const tag = location.opening
  const ref = reference
  const [first = '', last = first, extra] = ref.split(':')
  const start = parseA1(first)
  const end = parseA1(last)
  if (!start || !end || extra !== undefined) {
    throw new StructuralShiftError('A pivot table has an invalid output reference.')
  }
  const pageRows = Number(location.attributes.get('rowPageCount') ?? 0)
  const pageColumns = Number(location.attributes.get('colPageCount') ?? 1)
  // The report filters sit above the body with a blank separator row and
  // occupy pairs of caption/value cells from the body's leftmost column.
  const filterTop = pageRows > 0 ? start.row - pageRows - 1 : start.row
  const reportRight = Math.max(end.column, start.column + (pageRows > 0 ? 2 * pageColumns - 1 : 0))
  if (
    !Number.isSafeInteger(pageRows) ||
    pageRows < 0 ||
    !Number.isSafeInteger(pageColumns) ||
    pageColumns < 0 ||
    filterTop < 0 ||
    start.row > end.row ||
    start.column > end.column ||
    end.row >= MAX_GRID_ROWS ||
    reportRight >= MAX_GRID_COLUMNS
  ) {
    throw new StructuralShiftError(`Pivot table output ${ref} has an invalid layout.`)
  }
  let rowDelta = 0
  let columnDelta = 0
  for (const op of rowColumnOps(ops)) {
    const row = axisOf(op) === 'row'
    const spanStart = row ? filterTop + rowDelta : start.column + columnDelta
    const spanEnd = row ? end.row + rowDelta : reportRight + columnDelta
    const shift = toShift(op)
    const movedStart = movePosition(spanStart, shift)
    const movedEnd = movePosition(spanEnd, shift)
    // A swap wholly inside a span can leave both endpoints unchanged while
    // reordering the interior, so check the three swap boundaries too.
    const crossesSwap =
      shift.swap &&
      [shift.swap.first.start, shift.swap.second.start, shift.swap.second.end + 1].some(
        (boundary) => spanStart < boundary && boundary <= spanEnd,
      )
    if (
      crossesSwap ||
      movedStart === null ||
      movedEnd === null ||
      movedEnd - movedStart !== spanEnd - spanStart
    ) {
      throw new StructuralShiftError(
        `A row or column change would disrupt pivot table output ${ref}.`,
      )
    }
    if (movedStart < 0 || movedEnd >= (row ? MAX_GRID_ROWS : MAX_GRID_COLUMNS)) {
      throw new StructuralShiftError(
        `A row or column change would move pivot table output ${ref} off the sheet.`,
      )
    }
    if (row) rowDelta += movedStart - spanStart
    else columnDelta += movedStart - spanStart
  }
  if (rowDelta === 0 && columnDelta === 0) return xml
  const shifted = toRef({
    startRow: start.row + rowDelta,
    startColumn: start.column + columnDelta,
    endRow: end.row + rowDelta,
    endColumn: end.column + columnDelta,
  })
  const updated = updateWorksheetTagAttribute(tag, 'ref', shifted)
  return xml.slice(0, location.start) + updated + xml.slice(location.start + tag.length)
}

/// Where a file range lands after the journaled ops, by the rule shiftTablePart
/// applies to a table's ref at save (interior inserts grow it, deletes shrink
/// it); null when it is deleted outright.
export function shiftCellArea(area: CellArea, ops: readonly StructuralOp[]): CellArea | null {
  let current: CellArea | null = area
  for (const op of rowColumnOps(ops)) {
    if (current === null) return null
    current = moveArea(current, toShift(op), axisOf(op))
  }
  return current
}

// A1-style token, optionally sheet-qualified: cell, cell range, whole-column
// range, or whole-row range. The leading guard keeps defined-name characters
// from being misread as references. The unquoted sheet qualifier accepts any
// Unicode letter — Excel allows unquoted non-ASCII sheet names (Arabic, CJK),
// and an ASCII-only qualifier made such references invisible to every
// consumer (the formula closure then never loaded their precedents).
export const FORMULA_REFERENCE_PATTERN = new RegExp(
  "(^|[^\\p{L}\\p{N}_.$'!:\\\\])" +
    "(?:('(?:[^']|'')+'|[\\p{L}_][\\p{L}\\p{N}_.]*)!)?" +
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
  return row < 1 || row > MAX_GRID_ROWS || lettersToColumn(cell[1]!.toUpperCase()) >= MAX_GRID_COLUMNS
}

function shiftLocalHyperlinkLocation(
  location: string,
  sheetName: string,
  shift: Shift,
  axis: Axis,
): string | null {
  const [match] = location.matchAll(FORMULA_REFERENCE_PATTERN)
  if (match?.[0] !== location || match[1] !== '') return location
  const [, , qualifier, token] = match
  if (!token || (qualifier !== undefined && !qualifierMatches(qualifier, sheetName))) {
    return location
  }
  const moved = shiftReferenceToken(token, shift, axis)
  if (moved === null) return null
  return qualifier === undefined ? moved : `${qualifier}!${moved}`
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

/// Numeric workbook qualifiers in SpreadsheetML formulas, with the digit span
/// so a link can be renumbered without changing the rest of the reference.
export function* externalWorkbookReferences(formula: string) {
  const markers = /["'[]/g
  const bareQualifier = /\[(\d+)\][^\s!(),;"'^&*<>=+\-*/[\]]*!/y
  for (let match = markers.exec(formula); match; match = markers.exec(formula)) {
    const { index } = match
    const marker = match[0]
    if (marker === '"') {
      markers.lastIndex = formulaQuoteEnd(formula, index, marker)
      continue
    }
    if (marker === "'") {
      const end = formulaQuoteEnd(formula, index, marker)
      markers.lastIndex = end
      if (formula[end] !== '!') continue
      const digits = /^'\[(\d+)\]/.exec(formula.slice(index, end))?.[1]
      if (digits) yield { index: Number(digits), start: index + 2, end: index + 2 + digits.length }
      continue
    }
    // A table identifier followed by brackets, or a nested bracket group,
    // belongs to a structured reference. Skip its contents as a unit.
    bareQualifier.lastIndex = index
    const digits = /[\p{L}\p{N}_.\\\]]/u.test(formula[index - 1] ?? '')
      ? undefined
      : bareQualifier.exec(formula)?.[1]
    if (digits) {
      markers.lastIndex = bareQualifier.lastIndex
      yield { index: Number(digits), start: index + 1, end: index + 1 + digits.length }
    } else {
      markers.lastIndex = formulaBracketEnd(formula, index)
    }
  }
}

/// Shifts A1 references in a formula, preserving `$` markers and other
/// sheets' qualified references. String literals are left untouched. A
/// reference fully inside a deleted range aborts (Excel would emit #REF!).
/// With qualifiedOnly, only references explicitly qualified with sheetName
/// shift — the mode for rewriting OTHER sheets' formulas.
export function shiftFormulaText(
  formula: string,
  sheetName: string,
  shift: Shift,
  axis: Axis,
  qualifiedOnly = false,
): string {
  let result = ''
  for (const { code, literal } of formulaCodeSegments(formula)) {
    result += shiftFormulaSegment(code, sheetName, shift, axis, qualifiedOnly) + literal
  }
  return result
}

function shiftFormulaSegment(
  segment: string,
  sheetName: string,
  shift: Shift,
  axis: Axis,
  qualifiedOnly: boolean,
): string {
  return segment.replace(
    FORMULA_REFERENCE_PATTERN,
    (full, lead: string, qualifier: string | undefined, token: string) => {
      // In an unquoted external reference, [book] precedes the sheet qualifier.
      if (lead === ']') return full
      if (qualifier === undefined && qualifiedOnly) return full
      if (qualifier !== undefined && !qualifierMatches(qualifier, sheetName)) return full
      const shifted = shiftReferenceToken(token, shift, axis)
      if (shifted === null) {
        throw new StructuralShiftError(
          `A formula references the deleted range (${token}) — deletion aborted.`,
        )
      }
      return `${lead}${qualifier === undefined ? '' : `${qualifier}!`}${shifted}`
    },
  )
}

function shiftReferenceToken(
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
    const parse = wholeColumn ? lettersToColumn : (label: string) => Number(label) - 1
    const format = wholeColumn ? columnToLetters : (index: number) => String(index + 1)
    const start = parse(whole[2])
    const end = parse(whole[4])
    if (clipToGrid && (start < 0 || end >= limit || start > end)) return null
    const moved = moveRange(start, end, shift)
    if (moved === null || (clipToGrid && moved.start >= limit)) return null
    const movedEnd = clipToGrid ? Math.min(moved.end, limit - 1) : moved.end
    return `${whole[1]}${format(moved.start)}:${whole[3]}${format(movedEnd)}`
  }
  const parts = token.split(':')
  const cells = parts.map((part) => /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)$/.exec(part))
  if (cells.some((cell) => cell === null)) return token
  const parsed = cells.map((cell) => ({
    colDollar: cell?.[1] ?? '',
    column: lettersToColumn(cell?.[2] ?? 'A'),
    rowDollar: cell?.[3] ?? '',
    row: Number(cell?.[4]) - 1,
  }))
  const first = parsed[0]
  if (!first) return token
  if (parsed.length === 1) {
    const moved = movePosition(axis === 'row' ? first.row : first.column, shift)
    if (moved === null || (clipToGrid && moved >= limit)) return null
    const row = axis === 'row' ? moved : first.row
    const column = axis === 'column' ? moved : first.column
    return `${first.colDollar}${columnToLetters(column)}${first.rowDollar}${row + 1}`
  }
  const second = parsed[1]
  if (!second) return token
  const rowStart = clipToGrid ? Math.min(first.row, second.row) : first.row
  const rowEnd = clipToGrid ? Math.max(first.row, second.row) : second.row
  const columnStart = clipToGrid ? Math.min(first.column, second.column) : first.column
  const columnEnd = clipToGrid ? Math.max(first.column, second.column) : second.column
  const moved = axis === 'row'
    ? moveRange(rowStart, rowEnd, shift)
    : moveRange(columnStart, columnEnd, shift)
  if (moved === null || (clipToGrid && moved.start >= limit)) return null
  const movedEnd = clipToGrid ? Math.min(moved.end, limit - 1) : moved.end
  const startRow = axis === 'row' ? moved.start : rowStart
  const endRow = axis === 'row' ? movedEnd : rowEnd
  const startColumn = axis === 'column' ? moved.start : columnStart
  const endColumn = axis === 'column' ? movedEnd : columnEnd
  return (
    `${first.colDollar}${columnToLetters(startColumn)}${first.rowDollar}${startRow + 1}` +
    `:${second.colDollar}${columnToLetters(endColumn)}${second.rowDollar}${endRow + 1}`
  )
}

/// Shared-formula expansion (OOXML 18.3.1.40): the master's relative
/// references shift by the follower's (row, column) offset; `$`-anchored
/// components stay put. Null when a shifted reference leaves the sheet.
export function translateSharedFormula(
  formula: string,
  rowDelta: number,
  columnDelta: number,
): string | null {
  if (rowDelta === 0 && columnDelta === 0) return formula
  let failed = false
  const moveReferences = (segment: string) =>
    segment.replace(
      FORMULA_REFERENCE_PATTERN,
      (full, lead: string, qualifier: string | undefined, token: string) => {
        const moved = translateSharedToken(token, rowDelta, columnDelta)
        if (moved === null) {
          failed = true
          return full
        }
        return `${lead}${qualifier === undefined ? '' : `${qualifier}!`}${moved}`
      },
    )
  let translated = ''
  for (const { code, literal } of formulaCodeSegments(formula)) {
    translated += moveReferences(code) + literal
  }
  return failed ? null : translated
}

function formulaBracketEnd(formula: string, start: number): number {
  let depth = 1
  for (let index = start + 1; index < formula.length; index += 1) {
    const char = formula[index]
    if (char === "'" && /[[\]#'@]/.test(formula[index + 1] ?? '')) index += 1
    else if (char === '[') depth += 1
    else if (char === ']' && --depth === 0) return index + 1
  }
  return formula.length
}

function formulaQuoteEnd(formula: string, start: number, quote: string): number {
  for (let index = start + 1; index < formula.length; index += 1) {
    if (formula[index] !== quote) continue
    if (formula[index + 1] !== quote) return index + 1
    index += 1
  }
  return formula.length
}

function* structuredTableReferenceTokens(formula: string) {
  const tokens = /["'[]|[\p{L}\p{N}_.\\]+/gu
  for (let match = tokens.exec(formula); match; match = tokens.exec(formula)) {
    const token = match[0]
    const start = match.index
    const end = tokens.lastIndex
    if (token === '"' || token === "'") {
      tokens.lastIndex = formulaQuoteEnd(formula, start, token)
      continue
    }
    if (token === '[') {
      tokens.lastIndex = formulaBracketEnd(formula, start)
      continue
    }
    if (formula[end] !== '[' || formula[start - 1] === ']') continue
    if (formula[start - 1] === '!') {
      const qualifier = formula.slice(0, start)
      if (
        /\][\p{L}\p{N}_.\\]*!$/u.test(qualifier) ||
        /'(?:[^']|'')*'!$/u.exec(qualifier)?.[0]?.includes('[')
      )
        continue
    }
    yield { token, start, end }
  }
}

export function findStructuredTableReference(
  formula: string,
  tableNames: ReadonlySet<string>,
): string | undefined {
  if (!formula.includes('[')) return undefined
  for (const { token } of structuredTableReferenceTokens(formula)) {
    const name = token.toLowerCase()
    if (tableNames.has(name)) return name
  }
  return undefined
}

export function renameStructuredTableReferences(
  formula: string,
  names: ReadonlyMap<string, string>,
): string {
  let result = ''
  let cursor = 0
  for (const { token, start, end } of structuredTableReferenceTokens(formula)) {
    const replacement = names.get(token.toLowerCase())
    if (replacement === undefined || replacement === token) continue
    result += formula.slice(cursor, start) + replacement
    cursor = end
  }
  return result + formula.slice(cursor)
}

function translateSharedToken(token: string, rowDelta: number, columnDelta: number): string | null {
  if (isCellLikeDefinedName(token)) return token
  const parts = token.toUpperCase().split(':').map((part) => {
    const cell = /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)$/.exec(part)
    if (cell) {
      const column = translateOrdinal(
        lettersToColumn(cell[2] ?? 'A'),
        cell[1] === '$' ? 0 : columnDelta,
        MAX_GRID_COLUMNS - 1,
      )
      const row = translateOrdinal(
        Number(cell[4]) - 1,
        cell[3] === '$' ? 0 : rowDelta,
        MAX_GRID_ROWS - 1,
      )
      if (column === null || row === null) return null
      return `${cell[1]}${columnToLetters(column)}${cell[3]}${row + 1}`
    }
    const wholeColumn = /^(\$?)([A-Z]{1,3})$/.exec(part)
    if (wholeColumn) {
      const column = translateOrdinal(
        lettersToColumn(wholeColumn[2] ?? 'A'),
        wholeColumn[1] === '$' ? 0 : columnDelta,
        MAX_GRID_COLUMNS - 1,
      )
      if (column === null) return null
      return `${wholeColumn[1]}${columnToLetters(column)}`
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

export function qualifierMatches(qualifier: string, sheetName: string): boolean {
  const unquoted = qualifier.startsWith("'")
    ? qualifier.slice(1, -1).replaceAll("''", "'")
    : qualifier
  return unquoted.toLowerCase() === sheetName.toLowerCase()
}

function parseA1(ref: string): { row: number; column: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?([0-9]+)$/.exec(ref)
  if (!match?.[1] || !match[2]) return null
  return { row: Number(match[2]) - 1, column: lettersToColumn(match[1]) }
}

function lettersToColumn(letters: string): number {
  let column = 0
  for (const character of letters) {
    column = column * 26 + character.charCodeAt(0) - 64
  }
  return column - 1
}

function columnToLetters(column: number): string {
  let letters = ''
  let remaining = column + 1
  while (remaining > 0) {
    remaining -= 1
    letters = String.fromCharCode(65 + (remaining % 26)) + letters
    remaining = Math.floor(remaining / 26)
  }
  return letters
}

function decodeEntities(input: string): string {
  return input
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

function escapeXmlText(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeXmlAttribute(input: string): string {
  return escapeXmlText(input).replaceAll('"', '&quot;')
}
