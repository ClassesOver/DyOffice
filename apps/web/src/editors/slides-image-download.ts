import JSZip from 'jszip'
import {browserFileNameStem, downloadBrowserFile} from './browser-download'
import {exportImageArchiveName, exportImageNames} from '../../../../packages/electron-utils/src/export-image-names'

export async function downloadSlidesImages(baseName: string, format: 'png' | 'jpg', pages: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const safeName = browserFileNameStem(baseName, 'slides')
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
  const name = exportImageArchiveName(safeName, format)
  downloadBrowserFile(blob, name)
  return name
}
