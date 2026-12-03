import { sheetCsvToXlsxBuffer } from '@genoffice/xlsx-gateway/gateway/csv-import-xlsx'
import { isUtf8 } from 'node:buffer'
import { authError } from '../auth/sessions.ts'
import { MAX_OBJECT_BYTES } from '../../storage/object-store.ts'
import { generatedFileName } from '../../../../../../packages/web-contracts/src/generated-file-name.ts'
import type { FileService } from '../files/service.ts'

type Files = Pick<FileService,'stageUpload'|'receiveUpload'|'finishUpload'|'cancelUpload'>

export type AiXlsxInput = {title:string;sheetName?:string;content:string;layout?:import('@genoffice/xlsx-gateway/gateway/csv-import').SheetExportLayout}
export async function createAiXlsxDocument(files:Files,token:string,input:AiXlsxInput){
  const bytes=await sheetCsvToXlsxBuffer(input.content,input.sheetName||'Sheet1',{layout:input.layout})
  if(bytes.byteLength>MAX_OBJECT_BYTES)throw new Error('The generated workbook exceeds the Web file size limit.')
  return publishGeneratedDocument(files,token,generatedFileName(input.title,'.xlsx'),bytes)
}
export async function createAiCsvDocument(files:Files,token:string,title:string,input:Buffer){
  if(input.length > MAX_OBJECT_BYTES-3)throw authError(413)
  if(!input.length||!isUtf8(input))throw authError(400)
  const bytes=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),input])
  return publishGeneratedDocument(files,token,generatedFileName(title.trim().replace(/\.csv$/i,''),'.csv'),bytes)
}
async function publishGeneratedDocument(files:Files,token:string,name:string,bytes:Buffer){
  const upload=await files.stageUpload(token,{name,size:bytes.byteLength})
  try{
    await files.receiveUpload(token,upload.uploadId,bytes)
    return await files.finishUpload(token,upload.uploadId,undefined,{uniqueGeneratedName:true})
  }catch(error){
    await files.cancelUpload(token,upload.uploadId).catch(()=>{})
    throw error
  }
}
