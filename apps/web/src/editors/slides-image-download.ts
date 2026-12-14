import JSZip from 'jszip'
import {browserFileName, downloadBrowserFile} from './browser-download'
import {exportImageNames} from '../../../slides/src/shared/export-image-names'

export async function downloadSlidesImages(baseName: string, format: 'png' | 'jpg', pages: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const safeName = browserFileName(baseName, 'slides')
  const archive = new JSZip()
  const header = format === 'png' ? 'iVBORw0KGgo' : '/9j/'
  const names = exportImageNames(safeName, pages.length, format)
  for (const [index, name] of names.entries()) {
    const image = pages[index]!
    if (!image.startsWith(header)) throw new Error('Slide image could not be rendered')
    archive.file(name, image, {base64:true})
  }
  const blob = await archive.generateAsync({type:'blob',compression:'STORE'})
  signal.throwIfAborted()
  const name = `${safeName}-${format}.zip`
  downloadBrowserFile(blob, name)
  return name
}
