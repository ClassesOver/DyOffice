import {canDrawText} from '../../../../pdf/src/main/text-edit.ts'
import {createPdfProcessJob} from './pdf-process-job.mjs'
import {fail,hash,requireEnvelope} from './job-common.mjs'

function parseStyle(raw){
 const command=JSON.parse(raw)
 requireEnvelope(command,'fontCoverage','operations')
 const style=command.operations
 if(!style||typeof style!=='object'||Array.isArray(style)||Object.keys(style).some(key=>!['font','bold','italic'].includes(key)))fail('INVALID_REQUEST')
 if(style.font!==undefined&&!['arial','times','courier'].includes(style.font))fail('INVALID_REQUEST')
 if([style.bold,style.italic].some(flag=>flag!==undefined&&typeof flag!=='boolean'))fail('INVALID_REQUEST')
 return style
}
export function createIsolatedPdfFontCoverageJob(){
 return createPdfProcessJob('fontCoverage',parseStyle,new Set(['INVALID_REQUEST']))
}
export function createPdfFontCoverageJob(){
 return {async execute(input,raw){
  if(!Buffer.isBuffer(input)||input.length===0||input.length%2||input.length>40000)fail('INPUT_LIMIT')
  const style=parseStyle(raw)
  const drawable=canDrawText(input.toString('utf16le'),style.font,style.bold,style.italic)
  const bytes=Buffer.from([Number(drawable)])
  return {bytes,inputSha256:hash(input),sha256:hash(bytes),size:bytes.length}
 }}
}
