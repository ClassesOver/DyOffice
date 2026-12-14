import {webpDimensions} from '../../shared/webp-dimensions'
import {inspectPdfImageDraftBytes} from './pdf-image-draft-pixels'
import type {PdfImageBytes} from './pdf-types'

const MAX_BYTES=5*1024*1024,MAX_RGBA=32*1024*1024
function invalid():never{throw Error('图片格式无效或超过大小限制。')}
function dimensions(width:number,height:number){
 if(width<1||height<1||width>8192||height>8192||width*height*4>MAX_RGBA)invalid()
 return {width,height}
}
function readBytes(base64:string){
 if(typeof base64!=='string'||!base64.length||base64.length>Math.ceil(MAX_BYTES/3)*4||base64.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))invalid()
 let raw:string;try{raw=atob(base64)}catch{invalid()}
 if(raw.length>MAX_BYTES||btoa(raw)!==base64)invalid()
 return Uint8Array.from(raw,c=>c.charCodeAt(0))
}
function inspectGif(b:Uint8Array){
 const text=(o:number,n:number)=>String.fromCharCode(...b.subarray(o,o+n))
 if(b.length<14||!['GIF87a','GIF89a'].includes(text(0,6)))invalid()
 const v=new DataView(b.buffer),size=dimensions(v.getUint16(6,true),v.getUint16(8,true))
 let o=13,frames=0
 const table=(flags:number)=>flags&128?3*(1<<((flags&7)+1)):0
 const skip=(n:number)=>{if(o+n>b.length)invalid();o+=n}
 const blocks=()=>{while(true){if(o>=b.length)invalid();const n=b[o++]!;if(!n)return;skip(n)}}
 skip(table(b[10]!))
 while(o<b.length){
  const type=b[o++]!
  if(type===59){if(!frames||o!==b.length)invalid();return size}
  if(type===33){skip(1);blocks();continue}
  if(type!==44||o+9>b.length)invalid()
  const x=v.getUint16(o,true),y=v.getUint16(o+2,true),w=v.getUint16(o+4,true),h=v.getUint16(o+6,true),flags=b[o+8]!
  dimensions(w,h);if(x+w>size.width||y+h>size.height)invalid()
  o+=9;skip(table(flags));if(o>=b.length||b[o]!<2||b[o]!>8)invalid();o++;blocks();frames++
 }
 invalid()
}
/** GIF/WebP 保留首帧；在浏览器解码前扫描所有帧的尺寸及容器边界。 */
export async function normalizePdfGeneratedImage(image:{mime:string;base64:string},signal?:AbortSignal):Promise<PdfImageBytes>{
 signal?.throwIfAborted()
 if(image?.mime==='image/png'||image?.mime==='image/jpeg'){
  const original:PdfImageBytes={mime:image.mime,base64:image.base64};inspectPdfImageDraftBytes(original);return original
 }
 if(!image||!['image/gif','image/webp'].includes(image.mime))invalid()
 const bytes=readBytes(image.base64)
 let size:{width:number;height:number}
 if(image.mime==='image/gif')size=inspectGif(bytes)
 else{
  try{const {width,height}=webpDimensions(bytes);size=dimensions(width,height)}catch{invalid()}
 }
 signal?.throwIfAborted()
 const bitmap=await createImageBitmap(new Blob([bytes],{type:image.mime}),{imageOrientation:'none'})
 try{
  signal?.throwIfAborted();if(bitmap.width!==size.width||bitmap.height!==size.height)invalid()
  const canvas=document.createElement('canvas');canvas.width=size.width;canvas.height=size.height
  const context=canvas.getContext('2d');if(!context)throw Error('图片编辑画布不可用。')
  context.drawImage(bitmap,0,0)
  const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(Error('图片编码失败。')),'image/png'))
  signal?.throwIfAborted();if(blob.size>MAX_BYTES)invalid()
  const outputBytes=new Uint8Array(await blob.arrayBuffer());signal?.throwIfAborted();let raw=''
  for(let i=0;i<outputBytes.length;i+=32768)raw+=String.fromCharCode(...outputBytes.subarray(i,i+32768))
  const output:PdfImageBytes={mime:'image/png',base64:btoa(raw)},header=inspectPdfImageDraftBytes(output)
  if(header.width!==size.width||header.height!==size.height)invalid()
  signal?.throwIfAborted();return output
 }finally{bitmap.close()}
}
