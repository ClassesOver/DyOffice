import { namedPageImages,writePageImageFolder } from './page-image-folder'
import JSZip from 'jszip'
import {browserFileNameStem, decodeBrowserBase64, downloadBrowserFile} from './browser-download'
import {exportImageArchiveName, exportImageNames} from '../../../../packages/ui/src/export-image-names'

type ImageFormat = 'png' | 'jpg'
function checkImage(image:string,format:ImageFormat) {
  if(!image.startsWith(format==='png'?'iVBORw0KGgo':'/9j/')) throw new Error('Slide image could not be rendered')
}

export async function downloadSlidesImages(baseName:string,format:ImageFormat,count:number,pages:AsyncIterable<string>,signal:AbortSignal):Promise<string> {
  signal.throwIfAborted()
  const safeName=browserFileNameStem(baseName,'slides')
  const archive=new JSZip()
  const names=exportImageNames(safeName,count,format)
  let encodedChars=0
  for await(const {name,image} of namedPageImages(names,pages)){
    signal.throwIfAborted()
    checkImage(image,format)
    encodedChars+=image.length
    if(encodedChars>64*1024*1024) throw new Error('Slide image export exceeds the download size limit')
    archive.file(name,image,{base64:true})
  }
  const blob=await archive.generateAsync({type:'blob',compression:'STORE'})
  signal.throwIfAborted()
  const name=exportImageArchiveName(safeName,format)
  downloadBrowserFile(blob,name)
  return name
}

export async function writeSlideImageFolder(
  directory:FileSystemDirectoryHandle,baseName:string,format:ImageFormat,count:number,
  pages:AsyncIterable<string>,checkAccess:()=>void,language:'en'|'zh',
):Promise<string> {
  const names=exportImageNames(browserFileNameStem(baseName,'slides'),count,format)
  async function* imageBytes() {
    for await (const image of pages) {
      checkImage(image,format)
      yield decodeBrowserBase64(image)
    }
  }
  return writePageImageFolder(directory,names,imageBytes(),checkAccess,language)
}
