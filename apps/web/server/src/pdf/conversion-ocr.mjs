import {spawnSync} from 'node:child_process'
import {PNG} from 'pngjs'
import {MAX_OCR_PIXELS, MAX_TSV_BYTES, TESSERACT_ARGS, parseOcrLines, tesseractEnvironment} from './ocr.ts'

// The desktop converter calls its OCR callback inside a synchronous PDFium scope.
// Reserve most of the worker's 30 s deadline for layout and serialization.
export function createConversionOcr() {
  let remainingMs = 8000
  return png => {
    if (remainingMs < 1) return null
    const image = Buffer.from(png.buffer, png.byteOffset, png.byteLength)
    if (image.length < 24) return null
    const width = image.readUInt32BE(16), height = image.readUInt32BE(20)
    if (!width || !height || width * height > MAX_OCR_PIXELS) return null
    const start = performance.now()
    try {
      const result = spawnSync('tesseract', TESSERACT_ARGS, {
        input: image, encoding: 'utf8', timeout: Math.floor(remainingMs), killSignal: 'SIGKILL',
        maxBuffer: MAX_TSV_BYTES, env: tesseractEnvironment(),
      })
      if (result.error?.code === 'ENOENT') remainingMs = 0
      if (result.status !== 0) return null
      const lines = parseOcrLines(result.stdout, width, height)
      if (!lines.length) return null
      // PDFium renders onto an opaque page. Sample the same near-white tones
      // as the desktop OCR helper so incidental text in photos stays an image.
      const {data} = PNG.sync.read(image)
      const stride = Math.max(1, Math.floor(width * height / 200000))
      let paper = 0, samples = 0
      for (let i = 0; i < data.length; i += stride * 4) {
        if (Math.min(data[i], data[i+1], data[i+2]) >= 200) paper++
        samples++
      }
      return {
        paperShare: paper / samples,
        lines: lines.map(({text, confidence, box: [x0,y0,x1,y1]}) => ({
          text, confidence, box: {x0,y0,x1,y1},
        })),
      }
    } finally {
      remainingMs -= performance.now() - start
    }
  }
}
