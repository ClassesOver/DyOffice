// Private marked-content tag shared by the PDF OCR writer and Office converters.
const name = 'GenOfficeOCR'
const asciiName = new TextEncoder().encode(name + '\0')
const wideBytes = (name.length + 1) * 2

interface Heap {
  HEAPU8: Uint8Array
  _malloc(size: number): number
  _free(ptr: number): void
}

export function addOcrMark(m: Heap & { _FPDFPageObj_AddMark(obj: number, name: number): number }, obj: number): void {
  const ptr = m._malloc(asciiName.length)
  try {
    m.HEAPU8.set(asciiName, ptr)
    m._FPDFPageObj_AddMark(obj, ptr)
  } finally {
    m._free(ptr)
  }
}

export function hasOcrMark(m: Heap & {
  _FPDFPageObj_CountMarks(obj: number): number
  _FPDFPageObj_GetMark(obj: number, index: number): number
  _FPDFPageObjMark_GetName(mark: number, buffer: number, size: number, length: number): number
}, obj: number): boolean {
  const count = m._FPDFPageObj_CountMarks(obj)
  if (!count) return false
  const ptr = m._malloc(4 + wideBytes)
  try {
    for (let i = 0; i < count; i++) {
      const mark = m._FPDFPageObj_GetMark(obj, i)
      if (!m._FPDFPageObjMark_GetName(mark, ptr + 4, wideBytes, ptr)) continue
      if (new DataView(m.HEAPU8.buffer).getUint32(ptr, true) !== wideBytes) continue
      if (new TextDecoder('utf-16le').decode(m.HEAPU8.subarray(ptr + 4, ptr + 4 + wideBytes)) === name + '\0') return true
    }
    return false
  } finally {
    m._free(ptr)
  }
}
