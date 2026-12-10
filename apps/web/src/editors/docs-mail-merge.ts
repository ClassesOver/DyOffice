import type { MergeDataSource, MergeOutputRequest, MergeOutputResponse } from '../../../docs/src/shared/ipc'
import { BROWSER_MAIL_MERGE_MAX_OUTPUT_BYTES, mergeSourceFromRows } from '../../../docs/src/shared/merge-data'
import { csvRows, decodeCsvBuffer, sniffDelimiter } from '@genoffice/xlsx-gateway/gateway/csv-import'
import { browserExportStem, browserFileName, downloadBrowserFile } from './browser-download'
import { createPdfExtraction } from './pdf-extraction'

export const MAIL_MERGE_SOURCE_MAX_BYTES = 16 * 1024 * 1024
const ROW_LIMIT = 1001
const COLUMN_LIMIT = 256
const CELL_CHARACTER_LIMIT = 8192
const TOTAL_CHARACTER_LIMIT = 4 * 1024 * 1024
const WORKBOOK_LIMITS = {
  rows: ROW_LIMIT,
  columns: COLUMN_LIMIT,
  cellCharacters: CELL_CHARACTER_LIMIT,
  totalCharacters: TOTAL_CHARACTER_LIMIT,
  zip: { maxParts: 10000, maxPartBytes: 24 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 },
}

export async function readMailMergeSource(file: File, language: string, signal: AbortSignal): Promise<MergeDataSource> {
  const extension = file.name.split('.').pop()?.toLowerCase()
  const en = language === 'en'
  if (extension !== 'csv' && extension !== 'xlsx') {
    throw new Error(en ? 'Choose a CSV or XLSX recipient list.' : '请选择 CSV 或 XLSX 收件人列表。')
  }
  if (file.size === 0 || file.size > MAIL_MERGE_SOURCE_MAX_BYTES) {
    throw new Error(en ? 'Choose a nonempty recipient list up to 16 MiB.' : '请选择不超过 16 MiB 的非空收件人列表。')
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  signal.throwIfAborted()
  const rows: string[][] = []
  try {
    if (extension === 'csv') {
      const csv = decodeCsvBuffer(bytes, language)
      let characters = 0
      for (const row of csvRows(csv, sniffDelimiter(csv), {signal})) {
        characters += row.reduce((sum, cell) => sum + cell.length, 0)
        if (rows.length >= ROW_LIMIT || row.length > COLUMN_LIMIT || characters > TOTAL_CHARACTER_LIMIT ||
            row.some(cell => cell.length > CELL_CHARACTER_LIMIT)) throw new RangeError()
        rows.push(row)
      }
    } else {
      const { readSheetRows } = await import('@genoffice/xlsx-gateway/gateway/xlsx-row-reader')
      rows.push(...await readSheetRows(bytes, undefined, WORKBOOK_LIMITS))
    }
  } catch (error) {
    if (error instanceof RangeError) {
      throw new Error(en ? 'The recipient list exceeds its limits of 1,000 records, 256 columns, 8,192 characters per cell, or 4 Mi characters total.' : '收件人列表最多支持 1,000 条记录、256 列、每格 8,192 个字符及总计 4,194,304 个字符。')
    }
    throw new Error(en ? 'The recipient list could not be read.' : '无法读取收件人列表。')
  }
  signal.throwIfAborted()
  return mergeSourceFromRows(crypto.randomUUID(), file.name, rows)
}

export function mailMergeDocxName(value: string): string {
  const stem = browserFileName(value.replace(/\.docx$/i, ''), 'document').replace(/[\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, '_')
  const encoder = new TextEncoder()
  const characters = Array.from(stem)
  // Reserve space for the extension and a collision suffix.
  while (encoder.encode(characters.join('')).length > 245) characters.pop()
  return characters.join('') + '.docx'
}

export function namedMailMergeFiles({mode, files}: MergeOutputRequest): MergeOutputRequest['files'] {
  if (!files.length || files.length > ROW_LIMIT - 1 || files.some(file => !file.data.byteLength) ||
      ((mode === 'single' || mode === 'labels') && files.length !== 1) ||
      files.reduce((sum, file) => sum + file.data.byteLength, 0) > BROWSER_MAIL_MERGE_MAX_OUTPUT_BYTES) return []
  return files.map(file => ({...file, name: mailMergeDocxName(file.name)}))
}

export function createMailMergeWorkspaceOutput(options: Parameters<typeof createPdfExtraction>[0]) {
  const publisher = createPdfExtraction(options)
  type Batch = {
    files: MergeOutputRequest['files']
    destination: {folderId?: string; uniqueName: boolean}
    active: () => boolean
    written: number
  }
  let batch: Batch | undefined
  let writing = false
  function recovery() {
    if (!batch || writing) return
    return {kind: publisher.hasPending() ? 'confirm' : 'resume', count: batch.written, total: batch.files.length} as const
  }
  async function write(current: Batch, signal: AbortSignal) {
    writing = true
    try {
      if (publisher.hasPending()) {
        if (!await publisher.confirm(signal)) throw Error('The upload could not be confirmed')
        current.written++
      }
      for (const file of current.files.slice(current.written)) {
        if (!await publisher.publish(new Uint8Array(file.data), {
          ...current.destination, name: file.name, format: 'docx',
        }, current.active, signal, 'save')) throw Error('The document could not be published')
        current.written++
      }
      batch = undefined
      return {ok: true, count: current.written}
    } catch {
      if (!publisher.hasPending() && current.written === 0) batch = undefined
      return {ok: false, count: current.written}
    } finally {
      writing = false
    }
  }
  return {
    recovery,
    async publish(files: Batch['files'], destination: Batch['destination'], active: Batch['active'], signal: AbortSignal) {
      if (batch) return {ok: false, count: batch.written}
      batch = {files, destination, active, written: 0}
      return write(batch, signal)
    },
    async retry(signal: AbortSignal) {
      if (!batch || writing) return {ok: false, count: batch?.written ?? 0}
      return write(batch, signal)
    },
    stopRemaining() {
      if (recovery()?.kind !== 'resume') return false
      batch = undefined
      return true
    },
  }
}

function mergeDownloadName(stem: string, suffix: string): string {
  return browserExportStem(stem, 'document', suffix) + suffix
}

export async function downloadMailMerge(
  request: MergeOutputRequest,
  templateName: string,
  signal: AbortSignal,
): Promise<MergeOutputResponse> {
  signal.throwIfAborted()
  const files = namedMailMergeFiles(request)
  if (!files.length) return { ok:false }
  if (request.mode === 'single' || request.mode === 'labels') {
    const file = files[0]!
    const name = mergeDownloadName(file.name.slice(0, -5), '.docx')
    downloadBrowserFile(new Blob([file.data], {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}), name)
    return { ok:true, path:name, count:1 }
  }

  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // Compare canonical spellings when reserving names, but keep the recipient's spelling in the ZIP.
  const nameKey = (name: string) => name.normalize('NFC').toLowerCase()
  const used = new Set<string>()
  const nextSuffix = new Map<string, number>()
  for (const file of files) {
    const stem = file.name.slice(0, -5)
    let entry = mergeDownloadName(stem, '.docx')
    const baseKey = nameKey(entry)
    let suffix = nextSuffix.get(baseKey) ?? 2
    while (used.has(nameKey(entry))) entry = mergeDownloadName(stem, `-${suffix++}.docx`)
    nextSuffix.set(baseKey, suffix)
    zip.file(entry, file.data)
    used.add(nameKey(entry))
  }
  const archive = await zip.generateAsync({type:'blob',compression:'STORE'})
  signal.throwIfAborted()
  const name = mergeDownloadName(templateName.replace(/\.docx$/i, ''), '-merged.zip')
  downloadBrowserFile(archive, name)
  return { ok:true, path:name, count:files.length }
}
