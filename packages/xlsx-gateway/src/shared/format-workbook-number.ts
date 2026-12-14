import * as numfmt from 'numfmt'

export function formatWorkbookNumber(raw: number, format: string, date1904: boolean): string {
  try {
    const type = date1904 ? numfmt.getFormatInfo(format).type : undefined
    const serial = type === 'date' || type === 'datetime' ? raw + 1462 : raw
    return numfmt.format(format, serial, { nbsp: true, throws: false })
  } catch {
    return String(raw)
  }
}
