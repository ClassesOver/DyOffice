/** GenOffice desktop's family lookup folds full-width characters and separators. */
export function fontFamilyKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/[\s\-_]/g, '')
}

/** Preserve distinct declarations. An alternate spelling selects the first equivalent family. */
export function indexFontFamilies<T>(families: Iterable<readonly [string, T]>) {
  const exact = new Map<string, T>()
  const aliases = new Map<string, T>()
  for (const [name, value] of families) {
    exact.set(name.trim().toLowerCase(), value)
    const key = fontFamilyKey(name)
    if (key && !aliases.has(key)) aliases.set(key, value)
  }
  return (name: string) => exact.get(name.trim().toLowerCase()) ?? aliases.get(fontFamilyKey(name))
}
