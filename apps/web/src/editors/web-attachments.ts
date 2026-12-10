import { decodeTextBytes } from '../../../../packages/file-parse/src/decode-text'
import { TEXT_ATTACHMENT_EXTENSIONS } from '../../../../packages/file-parse/src/text-extensions'
import { SPREADSHEET_ATTACHMENT_EXTS } from '../../../sheets/src/shared/attachment-formats'
import { pickLocalFiles } from './pick-local-files'

const MAX_BYTES=50*1024*1024
const MAX_IMAGE_BYTES=5*1024*1024
const IMAGE_MIME:Record<string,string>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp'}
const SUPPORTED=new Set([...TEXT_ATTACHMENT_EXTENSIONS,'doc','docx','pdf','pptx','ppt','xlsx','xlsm','xls',...Object.keys(IMAGE_MIME)])
type Metadata={path:string;name:string;ext:string;sizeBytes:number}
type Parsed={ok:boolean;kind:'text'|'image'|'unsupported';text?:string;error?:string;truncated?:boolean;totalChars?:number}
type WebAttachment={file:File;metadata:Metadata;text?:string;truncated?:boolean}
type AddResult={accepted:Metadata[];rejected:string[]}
type Request=<T=unknown>(path:string,method?:string,body?:unknown,signal?:AbortSignal)=>Promise<T>

export function createWebAttachments(request:Request,format?:string){
 const pending=new Map<string,Promise<WebAttachment>>(),filePaths=new WeakMap<File,string>()
 const lifetime=new AbortController()
 let pastedImageSequence=0
 function pastedImageName(ext:string){
  const stamp=new Date().toISOString().slice(0,19).replace(/[-:]/g,'').replace('T','-')
  return `pasted-${stamp}-${++pastedImageSequence}.${ext}`
 }
 function register(file:File,source?:'clipboard'){
  if(lifetime.signal.aborted)return ''
  const known=filePaths.get(file);if(known&&pending.has(known))return known
  const path='web-attachment:'+crypto.randomUUID()
  filePaths.set(file,path)
  if(source==='clipboard'&&(!file.name||/^image\.(?:png|jpe?g|gif|webp)$/i.test(file.name))){
   const imageExt=Object.keys(IMAGE_MIME).find(ext=>IMAGE_MIME[ext]===file.type)
   if(imageExt)file=new File([file],pastedImageName(imageExt),{type:file.type,lastModified:file.lastModified})
  }
  const ext=file.name.split('.').at(-1)?.toLowerCase()??''
  const metadata={path,name:file.name,ext,sizeBytes:file.size}
  const result=(async()=>{
   if(!SUPPORTED.has(ext))throw new Error(`${file.name}: unsupported file type`)
   if(file.size===0&&!TEXT_ATTACHMENT_EXTENSIONS.has(ext))throw new Error(`${file.name}: empty file`)
   if(file.size>MAX_BYTES)throw new Error(`${file.name}: file exceeds the 50 MiB limit`)
   if(IMAGE_MIME[ext]&&file.size>MAX_IMAGE_BYTES)throw new Error(`${file.name}: image exceeds the 5 MiB limit`)
   const attachment:WebAttachment={file,metadata}
   if(!IMAGE_MIME[ext]){
    const parsed=await request<Parsed>(`/api/v1/ai/attachments/parse?name=${encodeURIComponent(file.name)}`,'POST',file,lifetime.signal)
    if(!parsed.ok||parsed.kind!=='text'||typeof parsed.text!=='string')throw new Error(parsed.error??`${file.name}: text extraction failed`)
    if(parsed.truncated && TEXT_ATTACHMENT_EXTENSIONS.has(ext) && typeof parsed.totalChars==='number' && parsed.totalChars>parsed.text.length){
     const fullText=decodeTextBytes(new Uint8Array(await file.arrayBuffer()))
     if(fullText?.length===parsed.totalChars && fullText.startsWith(parsed.text)){
      attachment.text=fullText
      return attachment
     }
    }
    // Excel merges the original file, independently of the extracted preview.
    if(parsed.truncated&&ext!=='xlsx'&&!(format==='xlsx'&&SPREADSHEET_ATTACHMENT_EXTS.has(ext)))
     throw new Error(`${file.name}: extracted text exceeds the Web attachment limit.`)
    attachment.text=parsed.text
    attachment.truncated=parsed.truncated===true
   }
   return attachment
  })()
  // A drop registers every path before the editor awaits the individual results.
  void result.catch(()=>{})
  pending.set(path,result)
  return path
 }
 async function collect<T>(items:readonly T[],pathFor:(item:T)=>string):Promise<AddResult>{
  const accepted:Metadata[]=[],rejected:string[]=[]
  for(const item of items){
   if(lifetime.signal.aborted)break
   const path=pathFor(item),task=pending.get(path)
   if(!task){rejected.push('Attachment is no longer available.');continue}
   try{
    accepted.push((await task).metadata)
   }catch(error){
    pending.delete(path)
    rejected.push(error instanceof Error?error.message:String(error))
   }
  }
  return lifetime.signal.aborted?{accepted:[],rejected:[]}:{accepted,rejected}
 }
 const addFiles=(files:readonly File[],source?:'clipboard')=>collect(files,file=>register(file,source))
 const addAttachmentPaths=(paths:readonly string[])=>collect(paths,path=>path)
 async function pickAttachments():Promise<AddResult>{
  if(lifetime.signal.aborted)return {accepted:[],rejected:[]}
  const accept=[...SUPPORTED].map(ext=>'.'+ext).join(',')
  return addFiles(await pickLocalFiles(accept,lifetime.signal,true))
 }
 async function readAttachment(path:string,offset=0,maxChars=24_000){
  try{const attachment=await pending.get(path);if(!attachment||lifetime.signal.aborted)throw new Error('Attachment is no longer available.')
   if(attachment.truncated)return {ok:false,truncated:true,error:`${attachment.metadata.name}: only partial extracted text is available; the original spreadsheet remains available for merge. Reading the full attachment text is unavailable.`}
   if(IMAGE_MIME[attachment.metadata.ext])throw new Error('Image attachments are sent with the message.')
   const text=attachment.text??''
   const start=Math.max(0,Math.floor(offset)||0)
   const length=Math.min(48_000,Math.max(1,Math.floor(maxChars)||1))
   return {ok:true,name:attachment.metadata.name,totalChars:text.length,offset:start,text:text.slice(start,start+length)}
  }catch(error){return {ok:false,error:error instanceof Error?error.message:String(error)}}
 }
 async function readAttachmentImage(path:string){
  try{
   const attachment=await pending.get(path);if(!attachment||lifetime.signal.aborted)throw new Error('Attachment is no longer available.')
   const mime=IMAGE_MIME[attachment.metadata.ext];if(!mime)throw new Error('Not an image attachment.')
   const bytes=new Uint8Array(await attachment.file.arrayBuffer())
   if(lifetime.signal.aborted)throw new Error('Attachment is no longer available.')
   let binary=''
   for(let offset=0;offset<bytes.length;offset+=0x8000)binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000))
   return {ok:true,base64:btoa(binary),mime}
  }catch(error){return {ok:false,error:error instanceof Error?error.message:String(error)}}
 }
 async function getFileForPath(path:string){
  try{
   const attachment=await pending.get(path)
   return lifetime.signal.aborted?null:attachment?.file??null
  }catch(error){
   if(lifetime.signal.aborted)return null
   throw error
  }
 }
 async function addPastedImage(data:ArrayBuffer,ext:string){
  const normalized=ext.toLowerCase(),mime=IMAGE_MIME[normalized]
  if(!mime)return {accepted:[],rejected:[`Unsupported image type: ${ext}`]}
  const name=pastedImageName(normalized)
  return addFiles([new File([data],name,{type:mime})])
 }
 return {pickAttachments,addFiles,getPathForFile(file:File,source?:'clipboard'){return file instanceof File?register(file,source):''},getFileForPath,addAttachmentPaths,addPastedImage,readAttachment,readAttachmentImage,dispose(){lifetime.abort();pending.clear()}}
}
