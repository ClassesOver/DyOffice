// Speaker notes are edited as plain text. Retain source XML for the formatting
// and fields that the text area cannot represent.
import diff from 'fast-diff'
import { escapeXmlText, sliceXmlChildren, type XmlChildSlice } from './xml-utils'

const paragraphs = new Set(['a:p'])
const runs = new Set(['a:r', 'a:fld', 'a:br'])
const textNodes = new Set(['a:t'])
const plainRun = (text: string) => `<a:r><a:rPr lang="zh-CN" dirty="0"/><a:t>${escapeXmlText(text)}</a:t></a:r>`
const emptyParaEnd = '<a:endParaRPr lang="zh-CN"/>'

interface NoteRun extends XmlChildSlice {
  textNode?: XmlChildSlice
  text: string
}
interface NoteLine {
  start: number
  text: string
  runs: NoteRun[]
  xml: string
  beforeBreak: string
  paragraph: { prefix: string; suffix: string; after: string; original: string; scope: string; separator: string }
}

function sourceLines(body: string, parts: XmlChildSlice[], decode: (text: string) => string): NoteLine[] {
  const lines: NoteLine[] = []
  for (const [i, part] of parts.entries()) {
    const xml = part.xml
    const children = sliceXmlChildren(xml)
    const content = children.filter(child => runs.has(child.name))
    const last = content.at(-1)
    const start = content[0]?.start ?? children.find(c => c.name === 'a:endParaRPr')?.start ?? xml.lastIndexOf('</a:p')
    const end = last ? last.start + last.xml.length : start
    const opening = /^<a:p(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(xml)![0]
    // The new paragraph inherits scoped namespace and compatibility declarations,
    // but must not duplicate identifiers attached to the source paragraph.
    const scope = [...opening.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"[^"]*"|'[^']*')/g)]
      .filter(([, name]) => name === 'xmlns' || /^(?:xmlns|xml|mc):/.test(name!))
      .map(attr => attr[0]).join('')
    const paragraph = {
      scope,
      separator: '</a:p><a:p' + scope + '>' + (children.find(child => child.name === 'a:pPr')?.xml ?? ''),
      prefix: start < 0 ? xml.replace(/\/>$/, '>') : xml.slice(0, start),
      suffix: start < 0 ? '</a:p>' : xml.slice(end),
      after: parts[i + 1] ? body.slice(part.start + xml.length, parts[i + 1]!.start) : '',
      original: xml,
    }
    let from = Math.max(start, 0), beforeBreak = '', lineRuns: NoteRun[] = []
    const finish = (to: number) => {
      lines.push({start: part.start + from, text: lineRuns.map(r => r.text).join(''), runs: lineRuns, xml: xml.slice(from, to), beforeBreak, paragraph})
    }
    for (const child of content) {
      if (child.name === 'a:br') {
        finish(child.start)
        lineRuns = []
        from = child.start + child.xml.length
        beforeBreak = child.xml
      } else {
        const textNode = sliceXmlChildren(child.xml, textNodes)[0]
        const raw = textNode?.xml.replace(/<!--[\s\S]*?-->/g, '') ?? ''
        const text = decode(raw.replace(/^<a:t(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>|<\/a:t\s*>$/g, ''))
        lineRuns.push({...child, start: child.start - from, textNode, text})
      }
    }
    finish(Math.max(end, 0))
  }
  return lines
}

export function notesBodyText(body: string, decode: (text: string) => string): string {
  return sourceLines(body, sliceXmlChildren(body, paragraphs), decode).map(line => line.text).join('\n').replace(/\n+$/, '')
}

function renderRun(run: NoteRun, text: string): string {
  if (text === run.text) return run.xml
  // Editing a field's displayed value turns it into ordinary text, so Office
  // cannot regenerate the old value on open.
  if (run.name === 'a:fld') {
    const style = sliceXmlChildren(run.xml).find(child => child.name === 'a:rPr')?.xml ?? ''
    return `<a:r>${style}<a:t>${escapeXmlText(text)}</a:t></a:r>`
  }
  const node = run.textNode
  if (!node) return text ? plainRun(text) : run.xml
  const opening = /^<a:t(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(node.xml)![0].replace(/\/>$/, '>')
  return run.xml.slice(0, node.start) + opening + escapeXmlText(text) + '</a:t>' + run.xml.slice(node.start + node.xml.length)
}

function spliceDiff(before: string, after: string): diff.Diff[] {
  let prefix = 0, suffix = 0
  const limit = Math.min(before.length, after.length)
  while (prefix < limit && before[prefix] === after[prefix]) prefix++
  while (suffix < limit - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
  // UTF-16 may give two different emoji a common half. Keep complete code
  // points in the replacement so projected breaks cannot divide a surrogate pair.
  if (prefix && /[\uD800-\uDBFF]/.test(before[prefix - 1]!)) prefix--
  if (suffix && /[\uDC00-\uDFFF]/.test(before[before.length - suffix]!)) suffix--
  return [
    [diff.EQUAL, before.slice(0, prefix)],
    [diff.DELETE, before.slice(prefix, before.length - suffix)],
    [diff.INSERT, after.slice(prefix, after.length - suffix)],
    [diff.EQUAL, before.slice(before.length - suffix)],
  ]
}

function textEdits(before: string, after: string): diff.Diff[] {
  // Bound the cost of aligning an oversized paste.
  return before.length + after.length <= 4096 ? diff(before, after) : spliceDiff(before, after)
}

function renderLine(line: NoteLine, text: string): string {
  if (line.text === text) return line.xml
  if (!line.runs.length) return text ? plainRun(text) : ''
  const updated = line.runs.map(run => run.text)
  let first = 0, last = updated.length - 1, start = 0, end = text.length
  // Reserve complete matching runs before aligning characters. Otherwise a
  // letter in a replacement can pull new text into an adjacent styled label.
  while (first < last && text.startsWith(updated[first]!, start)) {
    start += updated[first++]!.length
  }
  while (last > first && updated[last]!.length <= end - start &&
    text.startsWith(updated[last]!, end - updated[last]!.length)) {
    end -= updated[last--]!.length
  }
  const replacement = text.slice(start, end)
  if (first === last) updated[first] = replacement
  else {
    const previous = updated.slice(first, last + 1).join('')
    updated.fill('', first, last + 1)
    let run = first, offset = 0, insertion = first
    for (const [kind, value] of textEdits(previous, replacement)) {
      if (kind === diff.INSERT) {
        updated[insertion] += value
        continue
      }
      let consumed = 0
      while (consumed < value.length) {
        while (run < last && offset === line.runs[run]!.text.length) {
          run++
          offset = 0
        }
        if (kind === diff.DELETE && !consumed) insertion = run
        const count = Math.min(value.length - consumed, line.runs[run]!.text.length - offset)
        if (kind === diff.EQUAL) {
          updated[run] += value.slice(consumed, consumed + count)
          insertion = run
        }
        consumed += count
        offset += count
      }
    }
  }
  let cursor = 0
  const pieces = line.runs.map((r, i) => {
    const gap = line.xml.slice(cursor, r.start)
    cursor = r.start + r.xml.length
    return gap + renderRun(r, updated[i]!)
  })
  return pieces.join('') + line.xml.slice(cursor)
}

/** Insert hard paragraph boundaries at decoded character offsets, leaving every
 * whole run (including fields) in its original XML form. */
function splitLine(line: NoteLine, cuts: number[]): string {
  if (!cuts.length) return line.xml
  const separator = line.paragraph.separator
  const pieces: string[] = []
  let cut = 0, offset = 0, cursor = 0
  for (const run of line.runs) {
    pieces.push(line.xml.slice(cursor, run.start))
    let start = 0
    while (cut < cuts.length && cuts[cut]! < offset + run.text.length) {
      const end = cuts[cut++]! - offset
      if (start < end) pieces.push(renderRun(run, run.text.slice(start, end)))
      pieces.push(separator)
      start = end
    }
    pieces.push(renderRun(run, run.text.slice(start)))
    offset += run.text.length
    cursor = run.start + run.xml.length
  }
  pieces.push(line.xml.slice(cursor))
  while (cut++ < cuts.length) pieces.push(separator)
  return pieces.join('')
}

function lineBreakOffsets(lines: string[]): number[] {
  const offsets: number[] = []
  let length = 0
  for (let i = 0; i < lines.length - 1; i++) {
    length += lines[i]!.length
    offsets.push(length)
  }
  return offsets
}

/** Trace newlines through the textarea edit. Keeping newlines in the diff
 * anchors existing paragraph boundaries even when adjacent text is deleted.
 * A wholly new, deleted or moved paragraph uses the paragraph matcher instead. */
function projectBreaks(source: string[], target: string[]): number[] | undefined {
  const cuts: number[] = []
  const keptSource = new Set<number>(), keptTarget = new Set<number>()
  let offset = 0, oldLine = 0, newLine = 0
  for (const [kind, value] of textEdits(source.join('\n'), target.join('\n'))) {
    const chunks = value.split('\n')
    for (const [i, chunk] of chunks.entries()) {
      if (kind === diff.EQUAL && chunk.trim()) {
        keptSource.add(oldLine)
        keptTarget.add(newLine)
      }
      if (kind !== diff.INSERT) offset += chunk.length
      if (i === chunks.length - 1) continue
      if (kind !== diff.INSERT) oldLine++
      if (kind !== diff.DELETE) {
        cuts.push(offset)
        newLine++
      }
    }
  }
  if (source.some((line, i) => line.trim() && !keptSource.has(i)) ||
      target.some((line, i) => line.trim() && !keptTarget.has(i))) return undefined
  return cuts
}

function patchBreaks(body: string, old: NoteLine[], lines: string[], decode: (text: string) => string): string | undefined {
  let left = 0, oldEnd = old.length, newEnd = lines.length
  while (left < oldEnd && left < newEnd && old[left]!.text === lines[left]) left++
  while (oldEnd > left && newEnd > left && old[oldEnd - 1]!.text === lines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  // Include the adjacent text when the entire edit is an empty line.
  if (left === oldEnd || left === newEnd) {
    if (left > 0) left--
    else if (oldEnd < old.length) { oldEnd++; newEnd++ }
  }
  const source = old.slice(left, oldEnd), target = lines.slice(left, newEnd)
  if (!source.length || !target.length || source.some(line =>
    line.paragraph.original.endsWith('/>') || line.text.includes('\n'))) return undefined
  const original = source.map(line => line.text)
  const mixed = original.join('') !== target.join('')
  let breaks = lineBreakOffsets(target)
  if (mixed) {
    if (source.length === 1 && target.length === 1) return undefined
    const projected = projectBreaks(original, target)
    if (!projected) return undefined
    const oldBreaks = lineBreakOffsets(original)
    if (oldBreaks.length === projected.length && oldBreaks.every((offset, i) => offset === projected[i])) return undefined
    breaks = projected
  }
  const first = source[0]!
  const pieces = [body.slice(0, first.start)]
  let offset = 0, cut = 0, previousEnd = first.start
  for (const [i, line] of source.entries()) {
    if (i > 0 && breaks[cut] === offset) {
      pieces.push(body.slice(previousEnd, line.start))
      cut++
    } else if (i > 0) {
      const previous = source[i - 1]!.paragraph
      // Moving raw runs between different namespace scopes could change their
      // meaning. Keep the usual paragraph text-edit path for that case.
      if (previous.scope !== line.paragraph.scope) return undefined
      if (previous !== line.paragraph && previous.after) {
        if (previous.after.replace(/<!--[\s\S]*?-->/g, '').trim()) return undefined
        pieces.push(previous.after)
      }
    }
    const end = offset + line.text.length
    const cuts: number[] = []
    while (cut < breaks.length && (breaks[cut]! < end || i === source.length - 1)) {
      cuts.push(breaks[cut++]! - offset)
    }
    pieces.push(splitLine(line, cuts))
    previousEnd = line.start + line.xml.length
    offset = end
  }
  pieces.push(body.slice(previousEnd))
  const reflowed = pieces.join('')
  if (!mixed) return reflowed

  // The source now has the requested paragraph boundaries. Apply the text
  // edits inside each paragraph, so surviving runs and fields keep their XML.
  const parsed = sourceLines(reflowed, sliceXmlChildren(reflowed, paragraphs), decode)
  const edits: string[] = []
  let cursor = 0
  for (const [i, text] of target.entries()) {
    const line = parsed[left + i]!
    if (line.text === text) continue
    edits.push(reflowed.slice(cursor, line.start), renderLine(line, text))
    cursor = line.start + line.xml.length
  }
  return edits.join('') + reflowed.slice(cursor)
}

/** Exact matches get their original formatting even when paragraphs move. Use
 * the leading word to locate edited lines among insertions, then pair remaining
 * lines in order within each gap between matched paragraphs. */
function lineSources(old: NoteLine[], lines: string[]): Array<number | undefined> {
  const result = new Array<number | undefined>(lines.length).fill(undefined)
  const used = new Set<number>()
  let left = 0, right = lines.length - 1, oldRight = old.length - 1
  while (left <= right && left <= oldRight && old[left]!.text === lines[left]) {
    result[left] = left
    used.add(left++)
  }
  while (right >= left && oldRight >= left && old[oldRight]!.text === lines[right]) {
    result[right--] = oldRight
    used.add(oldRight--)
  }
  for (const key of [(s: string) => s, (s: string) => /^\s*\S+/.exec(s)?.[0]]) {
    const sources = new Map<string, number[]>()
    for (let i = old.length - 1; i >= 0; i--) {
      const k = key(old[i]!.text)
      if (used.has(i) || k === undefined) continue
      if (!sources.has(k)) sources.set(k, [])
      sources.get(k)!.push(i)
    }
    lines.forEach((line, i) => {
      if (result[i] !== undefined) return
      const k = key(line)
      const match = k === undefined ? undefined : sources.get(k)?.pop()
      if (match !== undefined) { result[i] = match; used.add(match) }
    })
  }
  let next = old.length
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i] !== undefined) next = result[i]!
    else {
      let first = i
      while (first > 0 && result[first - 1] === undefined) first--
      let source = first ? result[first - 1]! + 1 : 0
      for (let j = first; j <= i && source < next; j++) {
        while (source < next && used.has(source)) source++
        if (source < next) { result[j] = source; used.add(source++) }
      }
      i = first
    }
  }
  return result
}

export function patchNotesBody(body: string, text: string, decode: (text: string) => string): string {
  const parts = sliceXmlChildren(body, paragraphs)
  const old = sourceLines(body, parts, decode)
  if (old.map(line => line.text).join('\n').replace(/\n+$/, '') === text) return body
  const lines = text.split('\n')
  // Office commonly keeps trailing empty paragraphs with an end-run style.
  // These are invisible to the notes editor; keep them in the document.
  let visible = old.length
  while (visible && !old[visible - 1]!.text) visible--
  const editable = Math.max(visible, Math.min(old.length, 1))
  // Leave Office's invisible trailing placeholder paragraphs in the suffix.
  // Explicit trailing newlines are reconciled with those placeholders below.
  if (visible && lines.at(-1) !== '') {
    const reflowed = patchBreaks(body, old.slice(0, visible), lines, decode)
    if (reflowed !== undefined) return reflowed
  }
  const sources = lineSources(old.slice(0, editable), lines)
  let tail = lines.length
  while (tail && lines[tail - 1] === '' && sources[tail - 1] === undefined) tail--
  for (let index = editable; index < old.length; index++, tail++) {
    if (tail === lines.length) lines.push('')
    sources[tail] = index
  }
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const index = sources[i], line = index === undefined ? undefined : old[index]
    if (!line) {
      out.push('<a:p>', lines[i] ? plainRun(lines[i]!) : emptyParaEnd, '</a:p>')
      continue
    }
    const frame = line.paragraph
    if (frame.original.endsWith('/>') && !lines[i]) { out.push(frame.original, frame.after); continue }
    out.push(frame.prefix, renderLine(line, lines[i]!))
    while (i + 1 < lines.length) {
      const following = sources[i + 1]
      if (following === undefined || old[following]!.paragraph !== frame || !old[following]!.beforeBreak) break
      i++
      out.push(old[following]!.beforeBreak, renderLine(old[following]!, lines[i]!))
    }
    out.push(frame.suffix, frame.after)
  }
  const last = parts.at(-1)
  const start = parts[0]?.start ?? body.lastIndexOf('</p:txBody')
  return body.slice(0, start) + out.join('') + body.slice(last ? last.start + last.xml.length : start)
}
