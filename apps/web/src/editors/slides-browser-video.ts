import type {SlidesApi,VideoFileWrite} from '../../../slides/src/shared/ipc'
import {browserExportStemForSuffix,downloadBrowserFile} from './browser-download'

const BLOCK_BYTES=1024*1024
const MAX_VIDEO_BYTES=128*BLOCK_BYTES

type VideoFile={id:number;name:string;size:number;blocks:Map<number,Uint8Array<ArrayBuffer>>}

type VideoPicker = (options: {
  suggestedName: string
  types: {description: string; accept: Record<string, string[]>}[]
}) => Promise<FileSystemFileHandle>

/** Emulate the muxer's positioned file writes, including its final MP4 header patches. */
export function createBrowserVideoFiles(canDownload:()=>boolean,download=downloadBrowserFile){
  let nextId=0
  let file:VideoFile|undefined
  let selecting: number | undefined
  let disk: {id: number; stream: FileSystemWritableFileStream; size: number} | undefined
  const active=()=>selecting!==undefined || disk!==undefined || file!==undefined
  const picker=(globalThis as typeof globalThis & {showSaveFilePicker?: VideoPicker}).showSaveFilePicker
  const nameFor=(name:string)=>browserExportStemForSuffix(name.replace(/\.mp4$/i,''),'Presentation','.mp4')+'.mp4'
  const pickVideoSaveFile = typeof picker === 'function' ? async (name: string) => {
    if(active() || !canDownload()) return null
    const id=++nextId
    selecting=id
    try {
      const handle=await picker.call(globalThis,{
        suggestedName:nameFor(name),
        types:[{description:'MP4',accept:{'video/mp4':['.mp4']}}],
      })
      if(selecting!==id || !canDownload()) return null
      const stream=await handle.createWritable()
      if(selecting!==id || !canDownload()){
        await stream.abort()
        return null
      }
      disk={id,stream,size:0}
      return {id,name:handle.name}
    } catch(error) {
      if(error instanceof DOMException && error.name==='AbortError') return null
      throw error
    } finally {
      if(selecting===id) selecting=undefined
    }
  } : undefined
  const api:Pick<SlidesApi,'pickExportVideoPath'|'videoFileOpen'|'videoFileWrite'|'videoFileClose'>={
    async pickExportVideoPath(name){return canDownload()?nameFor(name):null},
    async videoFileOpen(name){
      if(active()||!canDownload())throw Error('Video export is unavailable.')
      file={id:++nextId,name:nameFor(name),size:0,blocks:new Map()}
      return file.id
    },
    async videoFileWrite({id,data,position}:VideoFileWrite){
      const end=position+data.byteLength
      if(disk?.id===id){
        const target=disk
        if(!canDownload() || position<0 || !Number.isSafeInteger(end)) throw Error('Invalid video write.')
        await target.stream.write({type:'write',position,data:data.slice()})
        target.size=Math.max(target.size,end)
        return
      }
      if(!file||file.id!==id||!canDownload())throw Error('Video export is no longer active.')
      if(!Number.isSafeInteger(position)||position<0||end>MAX_VIDEO_BYTES){
        file=undefined
        throw Error('The video exceeded the 128 MiB browser export limit.')
      }
      for(let offset=0;offset<data.byteLength;){
        const at=position+offset,index=Math.floor(at/BLOCK_BYTES),within=at%BLOCK_BYTES
        const count=Math.min(data.byteLength-offset,BLOCK_BYTES-within)
        let block=file.blocks.get(index)
        if(!block){block=new Uint8Array(BLOCK_BYTES);file.blocks.set(index,block)}
        block.set(data.subarray(offset,offset+count),within)
        offset+=count
      }
      file.size=Math.max(file.size,end)
    },
    async videoFileClose(id,discard){
      if(disk?.id===id){
        const target=disk
        try {
          if(discard || !target.size || !canDownload()){
            await target.stream.abort()
            if(!discard) throw Error('Video export is no longer active.')
          } else {
            await target.stream.close()
          }
        } finally {
          if(disk===target) disk=undefined
        }
        return
      }
      if(!file||file.id!==id){if(discard)return;throw Error('Video export is no longer active.')}
      const video=file
      file=undefined
      if(discard)return
      if(!video.size||!canDownload())throw Error('Video export is no longer active.')
      const parts:Uint8Array<ArrayBuffer>[]=[]
      for(let offset=0;offset<video.size;offset+=BLOCK_BYTES){
        const count=Math.min(BLOCK_BYTES,video.size-offset)
        const block=video.blocks.get(offset/BLOCK_BYTES)
        parts.push(block?.subarray(0,count)??new Uint8Array(count))
      }
      download(new Blob(parts,{type:'video/mp4'}),video.name)
    },
  }
  return {api,active,pickVideoSaveFile,dispose(){
    selecting=undefined
    file=undefined
    if(disk) void disk.stream.abort().catch(()=>{})
    disk=undefined
  }}
}
