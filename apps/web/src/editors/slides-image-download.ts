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
  let index=0,encodedChars=0
  for await(const image of pages){
    signal.throwIfAborted()
    checkImage(image,format)
    encodedChars+=image.length
    if(encodedChars>64*1024*1024) throw new Error('Slide image export exceeds the download size limit')
    archive.file(names[index++]!,image,{base64:true})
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
  let saved=0
  try{
    for await(const image of pages){
      checkAccess()
      checkImage(image,format)
      const bytes=decodeBrowserBase64(image)
      const file=await directory.getFileHandle(names[saved]!,{create:true})
      const stream=await file.createWritable()
      try{
        checkAccess()
        await stream.write(bytes)
        checkAccess()
        await stream.close()
      }catch(error){
        await stream.abort().catch(()=>{})
        throw error
      }
      saved++
    }
  }catch(error){
    const reason=error instanceof Error?error.message:String(error)
    throw new Error(language==='zh'
      ? `已保存 ${saved} / ${count} 张图片到 ${directory.name}。${names[saved]}：${reason}`
      : `Saved ${saved} / ${count} images to ${directory.name}. ${names[saved]}: ${reason}`)
  }
  return directory.name
}
