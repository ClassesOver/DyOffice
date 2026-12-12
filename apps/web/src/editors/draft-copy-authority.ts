import {isRevisionRef,type OpenFileResult,type RevisionRef} from '../../../../packages/web-contracts/src/api'
import {createLocalShellClient} from '../shell/local-client'
type BoundRequest=Awaited<ReturnType<ReturnType<typeof createLocalShellClient>['bindSession']>>['request']
export type DraftCopyAuthority={current():boolean;verify():Promise<boolean>;request?:BoundRequest;proof?:string}
export type DraftCopyFrame=HTMLIFrameElement&{dyofficeDraftCopySessionActive?:()=>boolean}
/** Only same-origin embedding with an explicit live Shell grant is accepted. */
export function draftCopyParentActive(stage:Window){
 try{
  if(stage.parent===stage)return true
  const frame=stage.frameElement as DraftCopyFrame|null
  return !!frame?.isConnected&&frame.ownerDocument.defaultView===stage.parent&&frame.dyofficeDraftCopySessionActive?.()===true
 }catch{return false}
}
/** Capture before opening document bytes; never adopt a later account's proof. */
export async function createDraftCopyAuthority(active:()=>boolean,send:typeof fetch=fetch):Promise<DraftCopyAuthority>{
 let valid=true
 const current=()=>{try{if(!active())valid=false}catch{valid=false}return valid}
 const client=createLocalShellClient(send)
 try{
  if(!current())throw Error('inactive')
  const original=await client.bindSession()
  if(!current())throw Error('inactive')
  return {current,request:original.request,proof:original.proof,async verify(){
   if(!current())return false
   try{await client.bindSession(original.proof);return current()}
   catch(error){
    const status=(error as {status?:number})?.status
    if(!(error instanceof TypeError||status===429||(typeof status==='number'&&status>=500)))valid=false
    return false
   }
  }}
 }catch{valid=false;return {current,verify:async()=>false}}
}

type CopyContent=Pick<RevisionRef,'size'|'sha256'>
export type PendingDraftCopy={upload:string;fileId:string;name:string;content:CopyContent;receipt?:RevisionRef}

export function preparedCopyContent(content:CopyContent|undefined):CopyContent{
 if(!content||typeof content.sha256!=='string'||!/^[a-f0-9]{64}$/.test(content.sha256)||!Number.isSafeInteger(content.size)||content.size<1||content.size>32*1024*1024)throw Error('Invalid prepared copy')
 return content
}

export async function uploadDraftCopyContent(request:BoundRequest,uploadId:string,blob:Blob,signal:AbortSignal):Promise<CopyContent>{
 const receipt=await request<CopyContent&{uploadId:string}>(`/api/v1/uploads/${encodeURIComponent(uploadId)}/content`,'PUT',blob,signal)
 if(receipt?.uploadId!==uploadId||receipt.size!==blob.size)throw Error('Invalid copy upload receipt')
 const digest=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())
 const sha256=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')
 if(receipt.sha256!==sha256)throw Error('Invalid copy upload receipt')
 return {size:blob.size,sha256}
}

export async function confirmDraftCopy(copy:PendingDraftCopy,sourceId:string,authority:DraftCopyAuthority,signal:AbortSignal){
 const {request,proof}=authority
 if(!request||!proof||!authority.current())throw Error('Draft session ended')
 if(!copy.receipt){
  const result=await request<OpenFileResult>(copy.upload+'/finish','POST',undefined,signal)
  if(!isRevisionRef(result?.file)||result.file.fileId===sourceId||result.file.fileId!==copy.fileId||result.format!==copy.name.split('.').at(-1)?.toLowerCase())throw Error('Invalid copy receipt')
  if(result.file.size!==copy.content.size||result.file.sha256!==copy.content.sha256)throw Error('Invalid copy receipt')
  copy.receipt=result.file
 }
 const receipt=copy.receipt
 const revision=await request<RevisionRef>(`/api/v1/files/${encodeURIComponent(receipt.fileId)}/revisions/${encodeURIComponent(receipt.revision)}`,'GET',undefined,signal)
 if(!isRevisionRef(revision)||revision.fileId!==receipt.fileId||revision.revision!==receipt.revision||revision.sha256!==receipt.sha256||revision.size!==receipt.size)throw Error('Unconfirmed copy revision')
 signal.throwIfAborted()
 if(window.parent!==window){
  const parent=window.parent as Window&{dyofficePdfCopySaved?:(receipt:RevisionRef,proof:string,signal:AbortSignal)=>Promise<void>}
  await parent.dyofficePdfCopySaved?.(receipt,proof,signal)
 }
}
