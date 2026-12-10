/** Parse localized print ranges into sorted, distinct, zero-based page indices. */
export function parsePrintRange(text: string, max: number): number[] | null {
  // IMEs can emit a fullwidth digit or hyphen alongside ASCII page numbers.
  const range = text.replace(/[０-９－]/g, char => char.normalize('NFKC'))
  const out = new Set<number>()
  const tokenRe = /\d+\s*[-–—~～〜]\s*\d+|\d+/g
  const parts = range.match(tokenRe) ?? []
  if (parts.length === 0) return null
  if (range.replace(tokenRe, '').replace(/[,，、;；\s]/g, '') !== '') return null
  for (const part of parts) {
    const m = /^(\d+)\s*[-–—~～〜]\s*(\d+)$|^(\d+)$/.exec(part)
    if (!m) return null
    const a = Number(m[1] ?? m[3])
    const b = Number(m[2] ?? m[3])
    if (a < 1 || b > max || a > b) return null
    for (let i = a; i <= b; i++) out.add(i - 1)
  }
  return [...out].sort((x, y) => x - y)
}
