const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
// windows-1252 maps every byte, so this fallback can never fail
const WINDOWS_1252_DECODER = new TextDecoder('windows-1252')

/**
 * BOM-aware text decode; invalid UTF-8 falls back to windows-1252 so callers
 * index what survives. null only for a BOM-declared UTF-32 file.
 */
export function decodeTextBytes(bytes: Uint8Array): string | null {
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) return null
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    if (bytes[2] === 0 && bytes[3] === 0) return null // UTF-32LE BOM
    // Preserve UTF-16 code units, including lone surrogates, as Buffer.toString('utf16le') does.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const parts: string[] = []
    for (let start = 2; start + 1 < bytes.length; start += 16_384) {
      const end = Math.min(start + 16_384, bytes.length)
      const units: number[] = []
      for (let i = start; i + 1 < end; i += 2) units.push(view.getUint16(i, true))
      parts.push(String.fromCharCode(...units))
    }
    return parts.join('')
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    // Node buffers have no 'utf-16be'; TextDecoder (full ICU, Node >= 14) does
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const payload = bom ? bytes.subarray(3) : bytes
  try {
    return FATAL_UTF8_DECODER.decode(payload)
  } catch {
    return WINDOWS_1252_DECODER.decode(payload)
  }
}
