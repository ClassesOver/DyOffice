type Size = { width: number; height: number }
export function webpDimensions(b: Uint8Array) {
  function invalid(): never {
    throw Error('Invalid WebP')
  }
  function dimensions(width: number, height: number): Size {
    if (width < 1 || height < 1) invalid()
    return { width, height }
  }
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength),
    text = (o: number) => String.fromCharCode(...b.subarray(o, o + 4)),
    u24 = (o: number) => b[o]! + b[o + 1]! * 256 + b[o + 2]! * 65536
  if (
    b.length < 20 ||
    text(0) !== 'RIFF' ||
    text(8) !== 'WEBP' ||
    v.getUint32(4, true) + 8 !== b.length
  )
    invalid()
  function bitstream(kind: string, o: number, n: number): Size {
    if (kind === 'VP8L') {
      if (n < 5 || b[o] !== 47 || b[o + 4]! & 224) invalid()
      const bits = v.getUint32(o + 1, true)
      return dimensions((bits & 16383) + 1, ((bits >>> 14) & 16383) + 1)
    }
    if (n < 10 || b[o]! & 1 || b[o + 3] !== 157 || b[o + 4] !== 1 || b[o + 5] !== 42) invalid()
    return dimensions(v.getUint16(o + 6, true) & 16383, v.getUint16(o + 8, true) & 16383)
  }
  function chunks(start: number, end: number, visit: (kind: string, o: number, n: number) => void) {
    let o = start
    while (o < end) {
      if (o + 8 > end) invalid()
      const kind = text(o),
        n = v.getUint32(o + 4, true),
        data = o + 8,
        next = data + n + (n % 2)
      if (next > end) invalid()
      visit(kind, data, n)
      o = next
    }
  }
  let canvas: Size | undefined,
    image: Size | undefined,
    animated = false,
    animationHeader = false,
    frames = 0
  chunks(12, b.length, (kind, o, n) => {
    if (kind === 'VP8X') {
      if (canvas || o !== 20 || n !== 10 || b[o]! & 193 || b[o + 1] || b[o + 2] || b[o + 3])
        invalid()
      animated = !!(b[o]! & 2)
      canvas = dimensions(u24(o + 4) + 1, u24(o + 7) + 1)
    } else if (kind === 'ANIM') {
      if (!animated || animationHeader || n !== 6 || frames) invalid()
      animationHeader = true
    } else if (kind === 'ANMF') {
      if (!animated || !animationHeader || !canvas || n < 16) invalid()
      const x = u24(o) * 2,
        y = u24(o + 3) * 2,
        w = u24(o + 6) + 1,
        h = u24(o + 9) + 1
      dimensions(w, h)
      if (x + w > canvas.width || y + h > canvas.height || b[o + 15]! & 252) invalid()
      let frame: Size | undefined
      chunks(o + 16, o + n, (sub, p, length) => {
        if (sub === 'VP8 ' || sub === 'VP8L') {
          if (frame) invalid()
          frame = bitstream(sub, p, length)
        } else if (sub !== 'ALPH') invalid()
      })
      if (!frame || frame.width !== w || frame.height !== h) invalid()
      frames++
    } else if (kind === 'VP8 ' || kind === 'VP8L') {
      if (animated || image) invalid()
      image = bitstream(kind, o, n)
    }
  })
  if (animated) {
    if (!frames) invalid()
    return canvas!
  }
  if (!image || (canvas && (canvas.width !== image.width || canvas.height !== image.height)))
    invalid()
  return image
}
