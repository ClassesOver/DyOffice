import type { PdfHostImageFolder } from '../../../pdf/src/renderer/page-image-export'
import { exportPdfPageImageName, fitExportStem, pdfImageExportStem } from '../../../../packages/ui/src/export-image-names'
import { imageDirectoryPicker, writePageImageFolder } from './page-image-folder'
import {mountDocumentHandoff} from './document-handoff'
import {createRoot} from 'react-dom/client'
import {useLayoutEffect} from 'react'
import {installScreenTips} from '@genoffice/ui'
import type {AgentSkill} from '@genoffice/agent-core'
import App,{type PdfAssistantView,type PdfHostConversionDraft,type PdfHostLifecycle,type PdfHostProtectedCopy,type PdfHostSaveCopy} from '../../../pdf/src/renderer/App'
import {PDF_NAV_SCHEME,parsePdfNavHref} from '../../../pdf/src/renderer/ai/pdf-nav'
import {AGENT_TOOLS,deleteInsertedTextTool,editBlock,editInsertedTextTool,editText,insertTextTool,listInsertedTextTool,markupText,moveInsertedTextTool,moveTextBlockTool,searchText} from '../../../pdf/src/renderer/ai/tools'
import {addNoteTool,deleteMarkupTool,deleteNoteTool,editNoteTool,readAnnotations,replyNoteTool} from '../../../pdf/src/renderer/ai/tools'
import {applyOpsTool,getOutlineTool,insertBlankPageTool,listFormFields,setHeaderFooterTool,setWatermarkTool} from '../../../pdf/src/renderer/ai/tools'
import {validatePdfStampOperation} from '../../../../packages/web-contracts/src/pdf-stamp-ops'
import {isPdfAttachmentName,MAX_PDF_ATTACHMENT_ADDITIONS,MAX_PDF_ATTACHMENT_BYTES} from '../../../../packages/web-contracts/src/pdf-attachment-limits'
import {deleteImageTool,insertImageTool,listPageImagesTool,replaceImageTool,rotateImageTool,sortImageRefs,transformImageTool} from '../../../pdf/src/renderer/ai/tools'
import {viewToPdf} from '../../../pdf/src/renderer/annotations'
import {findPatternsInIndex} from '../../../pdf/src/renderer/search'
import {isScannedText} from '../../../pdf/src/renderer/ocr-layer'
import {REDACT_PATTERNS,type RedactPattern} from '../../../pdf/src/renderer/redact-patterns'
import type {PageImageRef,RedactionInput,SignWithCertificateResult} from '../../../pdf/src/shared/ipc'
import type {PdfHostImageBake} from '../../../pdf/src/shared/ipc'
import {fileToCanvas} from '../../../pdf/src/renderer/SignatureDialog'
import {inspectPdfImageDraftBytes} from './pdf-image-draft-pixels'
import {normalizePdfGeneratedImage} from './pdf-generated-image'
import {PdfSelectionHint,pdfSelectionQuote} from '../../../pdf/src/renderer/ai/AiPanel'
import {LocaleProvider,useI18n} from '../../../pdf/src/renderer/i18n/locale'
import {type PdfApi,type PdfBrowserPrintPage,type PdfConvertFormat,type PdfPageGeometryOperation} from '../../../pdf/src/shared/ipc'
import {openNativePdfBrowserFile,type PresentWorkspaceCopy} from './native-pdf-browser-file'
import {MAX_PDF_DRAFT_BLANK_PAGES,MAX_PDF_EDIT_PAGES} from '../../shared/pdf-edit-structure.mjs'
import {loadEditorAssistant,editorAssistantNotice} from './editor-assistant-status'
import {resolveTurnImageAttachment,SharedEditorAssistant} from './shared-editor-assistant'
import {createEditorBridge} from '../../../../packages/browser-host/src/editor-bridge'
import type {AnalysisDocumentTarget,AnalysisTargetCapture} from '../../../../packages/web-contracts/src/analysis-document'
import {editorDocumentName,editorCloseDialogs,createEditorCloseLifecycle,installEditorCloseLifecycle} from './editor-close-lifecycle'
import {reportDocumentLoading,reportDocumentOpenError,registerDisplayedRevision,type DocumentLoadingState} from './document-loading-state'
import {createPdfCreateDocumentSkill,createPdfDocumentCreator,type PreparedAiDocumentCreator} from '../shell/pdf-create-document-skill'
import {createNativePdfPageCopies} from './native-pdf-page-copies'
import {messages} from './messages'
import {pdfWorkspaceCopyStrings} from './pdf-workspace-copy-strings'
import type {PdfRedactionReview} from './pdf-redactions'
import {browserAttachmentFileName,browserFileNameStem,decodeBrowserBase64,downloadBrowserFile} from './browser-download'
import {confirmWorkspaceCopy} from './web-ai-naming'
import {MAX_WORKSPACE_COPY_BYTES,type PdfCopyDestination,type PdfRedactedCopy} from './pdf-extraction'
import {printInBrowser} from './browser-print'
import {subscribeBrowserDocumentCommands,workspaceOpenAction} from './browser-document-command'
import {pickLocalFiles} from './pick-local-files'
import {createBrowserPdfCertificate} from './pdf-certificate'
import {createBrowserPdfSavedSignatures} from './pdf-saved-signatures'
import {selectPdfToInsert,selectReplacementPdf} from './native-pdf-replacement'
import {PDF_PAPER_SIZES,parsePdfPageRanges} from '../shell/pdf-page-inputs'
import {validatePdfPageOperations} from '../../../../packages/web-contracts/src/pdf-page-ops'
import type {RevisionRef} from '../../../../packages/web-contracts/src/api'
import '@genoffice/ui/tokens.css'
import '@genoffice/ui/screentip.css'
import '@genoffice/ui/ribbon-collapse.css'
import '../../../pdf/src/renderer/styles.css'
import '@genoffice/ui/ai-panel-prefs.css'
import {applyBrowserEditorTheme,browserEditorTheme} from './browser-editor-theme'
import {browserEditorAuthor} from './browser-editor-author'
import {installBrowserAssistantPreferences} from './browser-assistant-appearance'
import './native-pdf-assistant.css'

const element=document.getElementById('root')!
installEditorCloseLifecycle(window,{canClose:async()=>false,dispose:async()=>false})
reportDocumentLoading('reading')
async function mount(){
 const openWorkspaceFile=workspaceOpenAction()
 const params=new URLSearchParams(location.search),fileId=params.get('fileId')??''
 const canChooseWorkspaceFile=!params.has('sourceRevision')&&params.get('guest')!=='1'
 const grant=await openNativePdfBrowserFile({fileId,editorId:params.get('guest')==='1'?params.get('editorId')??undefined:undefined,expectedRevision:params.get('sourceRevision')??undefined})
 const documentName=()=>editorDocumentName(window,()=>grant.path.split('/').pop()||'document.pdf')
 const documentStem=()=>documentName().replace(/\.pdf$/i,'')
 const browserActions=new AbortController()
 const guest=params.get('guest')==='1'
 const [prefs,account,accountName]=await Promise.all([
  grant.getPreferences().catch(()=>undefined),
  guest?undefined:grant.accountIdentity(browserActions.signal).catch(()=>undefined),
  guest?'DSH':grant.username().catch(()=>'Web User'),
 ])
 const language=prefs?.language==='en'?'en':'zh'
 const copyText=pdfWorkspaceCopyStrings[language]
 const confirmSaveOutcome=messages[language].retry
 if(prefs){
  document.documentElement.lang=prefs.language
  applyBrowserEditorTheme(document.documentElement,prefs)
 }
 const {getTheme,onThemeChanged}=browserEditorTheme(prefs??{theme:'system'})
 const appearance=await installBrowserAssistantPreferences(prefs)
 const readingStorage={
  getItem:(key:string)=>account?localStorage.getItem(`${key}:${account.join(':')}`):null,
  setItem(key:string,value:string){
   if(account&&(window.parent===window||window.frameElement?.getClientRects().length))localStorage.setItem(`${key}:${account.join(':')}`,value)
  },
 }
 const inspectDocument=async(bytes:Uint8Array,encrypted:boolean)=>{
  grant.inspectSignatureMarker(bytes,encrypted)
  const {inspectNativePdf}=await import('./native-pdf-edit-restriction')
  return inspectNativePdf(bytes,encrypted,prefs?.language??'zh')
 }
 const author=browserEditorAuthor(prefs??{})
 const effectiveAuthor=(name:string)=>name.trim().replace(/\s+/g,' ')||accountName
 const unsubscribe=()=>()=>{}
 const empty=async()=>[]
 let disposed=false,view:PdfAssistantView|undefined
 let choosingAttachment=false
 const pickImageFolder=imageDirectoryPicker(window)
 const imageFolder: PdfHostImageFolder | undefined = pickImageFolder && {
  labels:language==='en'
   ? {png:'Save PNG images to folder…',jpg:'Save JPEG images to folder…'}
   : {png:'将 PNG 图片保存到文件夹…',jpg:'将 JPEG 图片保存到文件夹…'},
  async run(render){
   if(disposed||ribbonBusy||ribbonPending||redacting)return
   const base=grant.current()
   const assertCurrent=(revision:RevisionRef)=>{
    browserActions.signal.throwIfAborted()
    if(grant.current()!==revision)throw Error(language==='en'?'The PDF changed during export.':'导出期间 PDF 已发生变化。')
   }
   ribbonBusy=true
   try{
    let directory:FileSystemDirectoryHandle
    try{directory=await pickImageFolder({mode:'readwrite'})}
    catch(error){if(error instanceof DOMException&&error.name==='AbortError')return;throw error}
    assertCurrent(base)
    await render(async(name,format,pageNumbers,pages)=>{
     // Saving a dirty PDF before rendering can advance the revision.
     const revision=grant.current()
     const stem=pdfImageExportStem(name)
     const names=pageNumbers.map(page=>exportPdfPageImageName(stem,page,format))
     await writePageImageFolder(directory,names,pages,()=>assertCurrent(revision),language)
     return language==='en'?`Saved ${names.length} images to ${directory.name}`:`已保存 ${names.length} 张图片到 ${directory.name}`
    })
   }finally{ribbonBusy=false}
  },
 }
 const certificate=createBrowserPdfCertificate({
  path:grant.path,signal:browserActions.signal,current:grant.current,readPdf:grant.api.readFile,
  canSign:()=>isClean()&&!ribbonBusy&&!ribbonPending&&!redacting&&!review?.candidates.length&&!workspaceCopies?.hasPending(),
  deliverSigned:deliverSignedCopy,
 })
 const copyName=(value:string|undefined,fallback:string,extension='pdf',qualifier='')=>{
  const suffix='.'+extension
  const stem=value?.toLowerCase().endsWith(suffix)?value.slice(0,-suffix.length):value
  const ending=qualifier+suffix
  const clean=browserFileNameStem((stem??'').replace(/[\u202a-\u202e\u2066-\u2069]/gu,'_'),fallback)
  return fitExportStem(clean,ending)+ending
 }
 const api={
  ...grant.api,...certificate,...createBrowserPdfSavedSignatures(grant.accountIdentity,browserActions.signal),
  getUsername:async()=>guest?accountName:effectiveAuthor(await author.getAuthorName()),
  onUsernameChanged:guest?unsubscribe:handler=>author.onAuthorNameChanged(name=>handler(effectiveAuthor(name))),
  getTheme,onThemeChanged,
  getDefaultZoom:async()=>prefs?.pdfDefaultZoom??'width',
  listPrinters:empty,
  onLanguageChanged:unsubscribe,onFileRenamed:unsubscribe,onSaveAsFlow:unsubscribe,
  onCloseSaveRequest:unsubscribe,onSaveAsRequest:unsubscribe,onChromePressed:unsubscribe,
  onPrintRequest:(listener:()=>void)=>subscribeBrowserDocumentCommands({print:listener},()=>!disposed),
  async printBrowserPages(pages:readonly PdfBrowserPrintPage[]){
   if(disposed||!pages.length||pages.some(({src,widthPt,heightPt})=>
    !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(src)||
    !Number.isFinite(widthPt)||widthPt<=0||!Number.isFinite(heightPt)||heightPt<=0)){
    throw Error(prefs?.language==='en'?'PDF printing is unavailable.':'PDF 打印不可用。')
   }
   const paper=pages.map(({widthPt,heightPt},index)=>`@page sheet-${index}{size:${widthPt}pt ${heightPt}pt;margin:0}`).join('')
   const sheets=pages.map(({src,widthPt,heightPt},index)=>
    `<section style="page:sheet-${index};width:${widthPt}pt;height:${heightPt}pt"><img src="${src}"></section>`).join('')
   const html=`<!doctype html><style>${paper}body{margin:0}section{break-inside:avoid;overflow:hidden}section+section{break-before:page}img{display:block;width:100%;height:100%;object-fit:contain}</style>${sheets}`
   await printInBrowser(html,documentName())
  },
  async compareReadPdf(){
   try{
    const language=prefs?.language??'zh'
    const accept='application/pdf,.pdf'
    const file=!canChooseWorkspaceFile
     ? (await pickLocalFiles(accept,browserActions.signal))[0]
     : await (await import('./workspace-source-picker')).pickWorkspaceSourceFile(grant.workspaceSources,{
      title:language==='en'?'Select a PDF to compare':'选择要比较的 PDF',
      formats:['pdf'],language,maxBytes:MAX_WORKSPACE_COPY_BYTES,localAccept:accept,
     },browserActions.signal)
    if(!file)return {ok:false as const,canceled:true as const}
    if(!file.size||file.size>64*1024*1024)throw Error('PDF exceeds the comparison size limit.')
    const {readPdfComparisonPages}=await import('./pdf-browser-actions')
    const pages=await readPdfComparisonPages(new Uint8Array(await file.arrayBuffer()),undefined,browserActions.signal)
    return {ok:true as const,name:file.name,pageCount:pages.length,pages}
   }catch(error){return {ok:false as const,reason:error instanceof Error?error.message:String(error)}}
  },
  async compareReadOpen(path:string,password?:string){
   try{
    const base=grant.current()
    const {readPdfComparisonPages}=await import('./pdf-browser-actions')
    const pages=await readPdfComparisonPages(new Uint8Array(await grant.api.readFile(path)),password,browserActions.signal)
    if(base!==grant.current())throw Error('The PDF changed during comparison.')
    return {ok:true as const,name:grant.path.split('/').at(-1)!,pageCount:pages.length,pages}
   }catch(error){return {ok:false as const,reason:error instanceof Error?error.message:String(error)}}
  },
  async exportImages(request:Parameters<PdfApi['exportImages']>[0]){
   try{
    const {downloadPdfImages}=await import('./pdf-browser-actions')
    const archive=await downloadPdfImages(request,browserActions.signal)
    return {ok:true as const,savedDir:archive,count:request.images.length}
   }catch(error){return {ok:false as const,error:error instanceof Error?error.message:String(error)}}
  },
  async pickAttachmentFile(pending={count:0,bytes:0}){
   const cancelled={ok:false as const,cancelled:true as const}
   if(choosingAttachment)return cancelled
   const signal=browserActions.signal,base=grant.current()
   const zh=prefs?.language==='zh'
   choosingAttachment=true
   try{
    if(pending.count>=MAX_PDF_ATTACHMENT_ADDITIONS){
     throw Error(zh?`一次最多新增 ${MAX_PDF_ATTACHMENT_ADDITIONS} 个附件。`:`Add up to ${MAX_PDF_ATTACHMENT_ADDITIONS} attachments per save.`)
    }
    const file=canChooseWorkspaceFile
     ?await (await import('./workspace-source-picker')).pickWorkspaceSourceFile(grant.workspaceSources,{
      title:zh?'选择 PDF 附件':'Choose a PDF attachment',
      formats:['pdf','docx','xlsx','xlsm','pptx','csv'],language:zh?'zh':'en',localAccept:'',
      maxBytes:MAX_PDF_ATTACHMENT_BYTES,maxTotalBytes:MAX_PDF_ATTACHMENT_BYTES-pending.bytes,readAsAttachment:true,
     },signal)
     :(await pickLocalFiles('',signal))[0]
    if(!file)return cancelled
    if(!isPdfAttachmentName(file.name))throw Error(zh?'请选择名称有效的附件。':'Choose an attachment with a valid name.')
    if(file.size+pending.bytes>MAX_PDF_ATTACHMENT_BYTES){
     const limit=MAX_PDF_ATTACHMENT_BYTES/(1024*1024)
     throw Error(zh?`本次新增附件的总大小不能超过 ${limit} MiB。`:`New attachments can total up to ${limit} MiB per save.`)
    }
    const bytes=new Uint8Array(await file.arrayBuffer())
    signal.throwIfAborted()
    if(grant.current()!==base)throw Error(zh?'选择附件时 PDF 已发生变化，请重新选择。':'The PDF changed while choosing an attachment. Choose it again.')
    const parts:string[]=[]
    for(let offset=0;offset<bytes.length;offset+=32768)parts.push(String.fromCharCode(...bytes.subarray(offset,offset+32768)))
    return {ok:true as const,name:file.name,bytesBase64:btoa(parts.join(''))}
   }catch(error){return signal.aborted?cancelled:{ok:false as const,reason:error instanceof Error?error.message:String(error)}}
   finally{choosingAttachment=false}
  },
  async exportAttachment(path:string,name:string,data:string){
   const signal=browserActions.signal
   const zh=prefs?.language!=='en'
   const unavailable=zh?'当前无法导出附件。':'The attachment is unavailable.'
   try{
    signal.throwIfAborted()
    if(disposed||path!==grant.path||data.length>64*1024*1024)throw Error(unavailable)
    const bytes=decodeBrowserBase64(data)
    const download=(targetPath:string)=>{
     downloadBrowserFile(new Blob([bytes],{type:'application/octet-stream'}),targetPath)
     return {ok:true as const,targetPath}
    }
    const format=(['pdf','docx','xlsx','xlsm','pptx','csv'] as const).find(extension=>name.toLowerCase().endsWith('.'+extension))
    const publisher=workspaceCopies
    if(!publisher||!format||bytes.byteLength>MAX_WORKSPACE_COPY_BYTES||(!bytes.byteLength&&format!=='csv')){
     return download(browserAttachmentFileName(name))
    }
    if(ribbonBusy||ribbonPending||redacting||publisher.hasPending()){
     throw Error(zh?'请先完成待处理的 PDF 操作。':'Finish the pending PDF operation first.')
    }
    const base=grant.current()
    const active=()=>!disposed&&base===grant.current()
    const suggested=copyName(name,'attachment',format)
    ribbonBusy=true;ribbonError='';saveCopyNotice=''
    try{
     const destination=await confirmWorkspaceCopy(suggested,{
      locale:zh?'zh':'en',signal,request:grant.workspaceRequest,fileId,
      downloadLabel:zh?'下载附件':'Download attachment',
     })
     if(!destination||signal.aborted)return {ok:false as const,cancelled:true as const}
     if(!active())throw Error(unavailable)
     const targetPath=copyName(destination.name,'attachment',format)
     if(destination.download)return download(targetPath)
     if(!await publisher.publish(bytes,{name:targetPath,folderId:destination.folderId,format},active,signal,'save')){
      throw Error(unavailable)
     }
     saveCopyNotice=zh?`已保存副本：${targetPath}`:`Saved copy: ${targetPath}`
     return {ok:true as const,targetPath}
    }catch(error){
     ribbonPending=publisher.hasPending()
     ribbonError=error instanceof Error?error.message:String(error)
     if(signal.aborted)return {ok:false as const,cancelled:true as const}
     throw Error(ribbonPending
      ?(zh?'请确认附件的保存结果。':'Confirm the attachment’s save result.')
      :(zh?'无法保存附件。可以再次导出并选择下载附件。':'Could not save the attachment. Export it again and choose Download attachment.'))
    }finally{
     ribbonBusy=false
     if(!disposed)render()
    }
   }catch(error){return {ok:false as const,reason:error instanceof Error?error.message:String(error)}}
  },
  async mergePdf(
   {path,suggestedName}:Parameters<PdfApi['mergePdf']>[0],
   flushDraft:()=>Promise<boolean>=async()=>true,
  ):ReturnType<PdfApi['mergePdf']>{
   const fail=(error:string)=>({ok:false as const,error})
   const canceled={ok:true as const,canceled:true as const}
   const signal=browserActions.signal
   if(path!==grant.path||disposed||ribbonBusy||ribbonPending||redacting||review?.candidates.length){
    return fail('A PDF merge is unavailable while another page operation is pending.')
   }
   const initial=grant.current()
   const publisher=workspaceCopies
   const locale=prefs?.language==='en'?'en':'zh'
   if(publisher?.hasPending())return fail(locale==='en'?'Confirm the pending PDF copy before merging.':'请先确认待保存的 PDF 副本。')
   ribbonBusy=true;ribbonError=''
   try{
    const accept='application/pdf,.pdf'
    let files:File[]
    if(publisher){
     const {PDF_MERGE_MAX_FILES,PDF_MERGE_MAX_BYTES}=await import('./pdf-merge-download')
     const {pickWorkspaceSourceFiles}=await import('./workspace-source-picker')
     files=await pickWorkspaceSourceFiles(grant.workspaceSources,{
      title:locale==='en'?'Select PDFs to merge':'选择要合并的 PDF',
      formats:['pdf'],language:locale,localAccept:accept,
      maxFiles:PDF_MERGE_MAX_FILES,maxBytes:MAX_WORKSPACE_COPY_BYTES,maxTotalBytes:PDF_MERGE_MAX_BYTES-initial.size,
     },signal)
    }else{
     files=await pickLocalFiles(accept,signal,true)
    }
    if(!files.length)return canceled
    const {preparePdfMerge,validatePdfMergeFiles}=await import('./pdf-merge-download')
    signal.throwIfAborted()
    validatePdfMergeFiles(files)
    if(grant.current()!==initial)return fail('The PDF changed while selecting files. Retry the merge.')
    const destination=publisher
     ?await confirmWorkspaceCopy(suggestedName,{locale,signal,request:grant.workspaceRequest,fileId})
     :null
    if(publisher&&!destination)return canceled
    if(grant.current()!==initial)return fail('The PDF changed while choosing a destination. Retry the merge.')
    if(!await flushDraft())return canceled
    const revision=grant.current()
    const unchanged=()=>grant.current()===revision&&isClean()&&!redacting&&!review?.candidates.length
    const {merged,appended}=await preparePdfMerge(await grant.api.readFile(path),files,signal)
    signal.throwIfAborted()
    if(!unchanged())return fail('The PDF changed during the merge. Retry the merge.')
    const filename=copyName(destination?.name??suggestedName,'merged')
    if(publisher&&destination){
     if(merged.byteLength<=MAX_WORKSPACE_COPY_BYTES){
      const ok=await publisher.publish(merged,{name:filename,folderId:destination.folderId,uniqueName:true},unchanged,signal)
      if(!ok)return fail(locale==='en'?'Could not save the merged PDF.':'无法保存合并后的 PDF。')
      return {ok:true,savedPath:publisher.getReceipts()[0]!.fileId,appendedCount:appended}
     }
     const message=locale==='en'
      ?'The merged PDF exceeds the 32 MiB workspace file limit. Download it instead?'
      :'合并后的 PDF 超过工作区 32 MiB 的文件上限。要改为下载吗？'
     if(!window.confirm(message))return canceled
    }
    downloadBrowserFile(new Blob([merged],{type:'application/pdf'}),filename)
    return {ok:true,savedPath:filename,appendedCount:appended}
   }catch(error){
    ribbonPending=!!publisher?.hasPending()
    ribbonError=error instanceof Error?error.message:String(error)
    return signal.aborted?canceled:fail(ribbonError)
   }finally{
    ribbonBusy=false
    if(!disposed)render()
   }
  },
  setDirty(){},
  extractPages:({path,pages,suggestedName}:Parameters<PdfApi['extractPages']>[0])=>
   ribbonSingleCopy(path,suggestedName,'pages',(client,destination,signal)=>
    client.extract(pages.map(page=>page+1),signal,destination)),
  splitPdf:async({path,chunkSize,baseName}:Parameters<PdfApi['splitPdf']>[0])=>{
   const signal=browserActions.signal
   let canceled=false
   const result=await ribbonCopy(path,async client=>{
    const destination=await pickSplitDestination(baseName,signal)
    if(!destination){canceled=true;return false}
    return client.split(chunkSize,signal,destination)
   })
   if(canceled)return {ok:true as const,canceled:true as const}
   return result.ok?{ok:true as const,savedDir:'',count:copies!.getReceipts().length}:result
  },
  splitPages:({path,perPage,suggestedName}:Parameters<PdfApi['splitPages']>[0])=>
   ribbonSingleCopy(path,suggestedName,'split-pages',(client,destination,signal)=>
    client.layout({kind:'split',perPage},signal,destination)),
  mergePages:({path,perSheet,direction,separator,suggestedName}:Parameters<PdfApi['mergePages']>[0])=>
   ribbonSingleCopy(path,suggestedName,'merged-pages',(client,destination,signal)=>
    client.layout({kind:'merge',perSheet,direction,separator},signal,destination)),
 } satisfies Partial<PdfApi>
 const unavailable=async()=>{throw Error('PDF action is unavailable in this Web preview')}
 window.pdfApi=new Proxy<Partial<PdfApi>>(api,{get(target,key,receiver){
  return Reflect.has(target,key)?Reflect.get(target,key,receiver):unavailable
 }}) as PdfApi
 installScreenTips()
 const root=createRoot(element)
 let editor:PdfHostLifecycle|null=null,loading:DocumentLoadingState='reading'
 const unsubscribeSaveShortcuts=subscribeBrowserDocumentCommands(
  {save:()=>{void editor?.saveFromToolbar()},'save-as':()=>{void editor?.saveAsCopy()}},
  ()=>!disposed&&editor?.status==='ready',
 )
 let assistant:Awaited<ReturnType<typeof loadEditorAssistant>>['assistant']
 let realtime:ReturnType<typeof createEditorBridge>|undefined
 const copies=(()=>{
  try{
   const {dyofficeOpenPdfCopy:open,dyofficeRevealPdfCopy:reveal,dyofficePdfCopySaved:saved}=window.parent as Window&{
    dyofficeOpenPdfCopy?:PresentWorkspaceCopy
    dyofficeRevealPdfCopy?:PresentWorkspaceCopy
    dyofficePdfCopySaved?:PresentWorkspaceCopy
   }
   return open?grant.pageCopies(language,open,reveal,saved):undefined
  }catch{return undefined}
 })()
 const workspaceCopies=canChooseWorkspaceFile?copies:undefined
 const saveAsCopies=copies??grant.pageCopies(language)
 let ribbonBusy=false,ribbonPending=false,ribbonError=''
 async function pickSplitDestination(baseName:string,signal:AbortSignal){
  const base=grant.current(),locale=prefs?.language==='en'?'en':'zh'
  const chosen=await confirmWorkspaceCopy(baseName,{locale,signal,request:grant.workspaceRequest,fileId,batchPdf:true})
  signal.throwIfAborted()
  if(!chosen)return null
  if(disposed||base!==grant.current()||!isClean())throw Error('PDF copy authorization changed.')
  return {name:copyName(chosen.name,'split'),folderId:chosen.folderId}
 }
 async function deliverSignedCopy(bytes:Uint8Array<ArrayBuffer>,base:RevisionRef,signal:AbortSignal):Promise<SignWithCertificateResult>{
  const publisher=workspaceCopies
  const locale=prefs?.language==='en'?'en':'zh'
  const active=()=>!signal.aborted&&isClean()&&grant.current()===base
  const cancelled={ok:false,cancelled:true} as const
  const failure={ok:false,error:'sign-failed'} as const
  const name=copyName(documentStem()+'-signed','document-signed')
  const download=(path:string)=>{
   downloadBrowserFile(new Blob([bytes],{type:'application/pdf'}),path)
   return {ok:true,path} as const
  }
  if(!active())return failure
  if(!publisher)return download(name)
  if(ribbonBusy||ribbonPending||redacting||review?.candidates.length||publisher.hasPending())return failure
  ribbonBusy=true;ribbonError='';saveCopyNotice=''
  try{
   if(bytes.byteLength>MAX_WORKSPACE_COPY_BYTES){
    const prompt=locale==='en'
     ?'The signed PDF exceeds the 32 MiB workspace file limit. Download the signed copy?'
     :'签名后的 PDF 超过工作区 32 MiB 上限。要下载签名副本吗？'
    return window.confirm(prompt)&&active()?download(name):cancelled
   }
   const chosen=await confirmWorkspaceCopy(name,{locale,signal,request:grant.workspaceRequest,fileId,
    downloadLabel:locale==='en'?'Download signed copy':'下载签名副本',
   })
   if(!chosen||signal.aborted)return cancelled
   if(!active())return failure
   const path=copyName(chosen.name,'document-signed')
   if(chosen.download)return download(path)
   if(!await publisher.publish(bytes,{name:path,folderId:chosen.folderId},active,signal))return failure
   return {ok:true,path,workspace:true}
  }catch{
   ribbonPending=publisher.hasPending()
   if(ribbonPending){
    ribbonError=locale==='en'?'Confirm the signed copy’s save result.':'请确认签名副本的保存结果。'
    return {...cancelled,pending:true}
   }
   if(signal.aborted)return cancelled
   return failure
  }finally{
   ribbonBusy=false
   if(!disposed)render()
  }
 }
 async function ribbonSingleCopy(path:string,suggestedName:string,fallback:string,
  publish:(client:NonNullable<typeof copies>,destination:PdfCopyDestination,signal:AbortSignal)=>Promise<boolean>){
  const signal=browserActions.signal,base=grant.current(),locale=prefs?.language==='en'?'en':'zh'
  const name=copyName(suggestedName,fallback)
  let canceled=false
  const result=await ribbonCopy(path,async client=>{
   if(!workspaceCopies)return publish(client,{name},signal)
   const chosen=await confirmWorkspaceCopy(name,{locale,signal,request:grant.workspaceRequest,fileId})
   if(!chosen){canceled=true;return false}
   if(disposed||base!==grant.current())throw Error(locale==='en'?'The PDF changed while choosing a destination. Try again.':'选择保存位置时 PDF 已发生变化，请重试。')
   return publish(client,{name:copyName(chosen.name,fallback),folderId:chosen.folderId},signal)
  })
  return canceled?{ok:true as const,canceled:true as const}:result
 }
 async function ribbonCopy(path:string,run?:(client:NonNullable<typeof copies>)=>Promise<boolean>){
  const fail=(error:string)=>({ok:false as const,error})
  const client=run?copies:saveAsCopies
  if(path!==grant.path||disposed||!client||ribbonBusy||redacting)return fail(copyText.copyUnavailable)
  if(run&&(client.hasPending()||review?.candidates.length))return fail(copyText.finishFirst)
  if(!run&&!ribbonPending)return fail(copyText.nothingPending)
  ribbonBusy=true;ribbonError=''
  try{
   const ok=run?await run(client):await client.confirm(browserActions.signal)
   if(!ok)return fail(copyText.copyUnavailable)
   ribbonPending=false
   if(!run)saveCopyNotice=prefs?.language==='en'?'Copy saved.':'副本已保存。'
   return {ok:true as const,savedPath:client.getReceipts().at(-1)!.fileId}
  }catch(error){
   ribbonError=error instanceof Error?error.message:copyText.confirmationFailed
   ribbonPending=client.hasPending()
   return fail(ribbonError)
  }finally{
   ribbonBusy=false
   if(!disposed)render()
  }
 }
 const isClean=()=>{
  const state=editor?.state()
  return !disposed&&editor?.status==='ready'&&!!state&&!state.dirty&&!state.blocked
 }
 const canRewritePages=()=>!disposed&&!ribbonBusy&&!ribbonPending&&!redacting&&!review?.candidates.length
 const pickPageWorkspaceSource=!canChooseWorkspaceFile?undefined:async(signal:AbortSignal)=>{
  const {pickWorkspaceSourceFile}=await import('./workspace-source-picker')
  const language=prefs?.language??'zh'
  return pickWorkspaceSourceFile(grant.workspaceSources,{
   title:language==='en'?'Select a source PDF':'选择来源 PDF',formats:['pdf'],language,
   maxBytes:MAX_WORKSPACE_COPY_BYTES,allowLocal:false,
  },signal)
 }
 async function preparePageSource(selection:{pages:readonly number[]}|{afterPageIndex:number}){
  if(!canRewritePages()||!isClean())return null
  const revision=grant.current(),signal=browserActions.signal
  const check=()=>canRewritePages()&&grant.current()===revision
  ribbonBusy=true
  try{
   if('pages' in selection){
    const source=await selectReplacementPdf(selection.pages,signal,prefs?.language,pickPageWorkspaceSource)
    return source?()=>grant.writer.replacePages(selection.pages,source,check,signal):null
   }
   const source=await selectPdfToInsert(selection.afterPageIndex,signal,prefs?.language,pickPageWorkspaceSource)
   return source?()=>grant.writer.insertPdf(selection.afterPageIndex,source,check,signal):null
  }finally{
   ribbonBusy=false
  }
 }
 const allowAutosave=()=>canChooseWorkspaceFile&&canRewritePages()&&!recoverRedaction&&!recoverManual
 const hostSave={
  ...grant.writer,
  allowAutosave,
  async confirmAutosave(){
   const base=grant.current()
   const signal=AbortSignal.any([browserActions.signal,AbortSignal.timeout(10000)])
   const current=await grant.getPreferences(signal)
   return current.autoSave&&allowAutosave()&&grant.current()===base
  },
  savePageGeometry(operation:PdfPageGeometryOperation){
   const revision=grant.current()
   const check=()=>canRewritePages()&&grant.current()===revision
   return grant.writer.pageGeometry(operation,check,browserActions.signal)
  },
  preparePageReplacement:(pages:readonly number[])=>preparePageSource({pages}),
  preparePageImport:(afterPageIndex:number)=>preparePageSource({afterPageIndex}),
  revisionHistory:{
   current:()=>grant.current().revision,
   restore:(revision:string,baseRevision:string)=>grant.writer.restoreRevision(revision,
    ()=>canRewritePages()&&grant.current().revision===baseRevision,browserActions.signal),
  },
 }
 const exportProtectedCopy:PdfHostProtectedCopy['save']=async(path,protection,flushDraft)=>{
  const locale=prefs?.language==='en'?'en':'zh',zh=locale==='zh'
  const unavailable=zh?'当前无法生成受保护副本。':'The protected copy is unavailable.'
  const publisher=workspaceCopies,signal=browserActions.signal
  if(path!==grant.path||disposed||ribbonBusy||ribbonPending||redacting||review?.candidates.length||publisher?.hasPending())return {error:unavailable}
  const initial=grant.current(),close={close:true} as const
  const suggested=copyName(documentStem()+'-protected','protected')
  ribbonBusy=true;ribbonError='';saveCopyNotice=''
  try{
   const {createProtectedPdfCopy,isCopyPasswordValid,needsDistinctOwnerPassword}=await import('./pdf-protected-copy')
   signal.throwIfAborted()
   if(!isCopyPasswordValid(protection.userPassword)||!isCopyPasswordValid(protection.ownerPassword)){
    return {error:zh?'密码须为 1 至 127 个 UTF-8 字节，且不得包含空字符。':'Use 1 to 127 UTF-8 bytes for each password and omit NUL characters.'}
   }
   if(needsDistinctOwnerPassword(protection)){
    return {error:zh?'限制操作权限时，请使用不同的所有者密码。':'Use a distinct owner password to restrict permissions.'}
   }
   const chosen=publisher?await confirmWorkspaceCopy(suggested,{
    locale,signal,request:grant.workspaceRequest,fileId,
    downloadLabel:zh?'下载受保护副本':'Download protected copy',
   }):undefined
   if(publisher&&!chosen)return null
   if(signal.aborted||grant.current()!==initial)return {error:unavailable}
   if(!await flushDraft())return {error:zh?'待保存的编辑无法保存。':'Pending edits could not be saved.'}
   const revision=grant.current()
   // The save returns before React necessarily publishes the cleared draft.
   // Check the revision and ready state after retrieving the committed bytes.
   const bytes=new Uint8Array(await grant.api.readFile(path))
   const unchanged=()=>!signal.aborted&&grant.current()===revision&&isClean()&&!redacting&&!review?.candidates.length
   if(!unchanged())return {error:unavailable}
   const encrypted=await createProtectedPdfCopy(bytes,protection,signal)
   if(!unchanged())return {error:unavailable}
   const name=copyName(chosen?.name??suggested,'protected')
   if(publisher&&chosen&&!chosen.download){
    if(encrypted.byteLength<=MAX_WORKSPACE_COPY_BYTES){
     return await publisher.publish(encrypted,{name,folderId:chosen.folderId},unchanged,signal)?close:{error:unavailable}
    }
    const prompt=zh?'加密副本超过工作区 32 MiB 上限。要改为下载吗？':'The encrypted copy exceeds the 32 MiB workspace limit. Download it instead?'
    if(!window.confirm(prompt))return null
    if(!unchanged())return {error:unavailable}
   }
   downloadBrowserFile(new Blob([encrypted],{type:'application/pdf'}),name)
   return close
  }catch{
   ribbonPending=!!publisher?.hasPending()
   if(ribbonPending){
    ribbonError=zh?'请确认加密副本的保存结果。':'Confirm the encrypted copy’s save result.'
    return close
   }
   return signal.aborted?null:{error:unavailable}
  }finally{
   ribbonBusy=false
   if(!disposed)render()
  }
 }
 const protectedCopyHost:PdfHostProtectedCopy|undefined=globalThis.crypto?.subtle?{
  title:workspaceCopies
   ?(prefs?.language==='en'?'Save a protected copy':'保存受保护副本')
   :(prefs?.language==='en'?'Download a protected copy':'下载受保护副本'),
  description:workspaceCopies
   ?(prefs?.language==='en'
    ?'Choose a destination for the encrypted copy. Pending edits will be saved to the original first. The passwords apply only to the copy.'
    :'请选择加密副本的位置。待保存的编辑会先保存到原件。密码仅用于副本。')
   :(prefs?.language==='en'
    ?'Continue to save pending edits to the workspace document and download an encrypted PDF. The passwords apply only to the copy.'
    :'继续后会先保存工作区原件中的待保存编辑，再下载加密 PDF。密码仅用于副本。'),
  action:workspaceCopies
   ?(prefs?.language==='en'?'Choose where to save':'选择保存位置')
   :(prefs?.language==='en'?'Download protected copy':'下载受保护副本'),
  save:exportProtectedCopy,
 }:undefined
 registerDisplayedRevision(()=>isClean()?grant.current().revision:undefined)
 const savedPageCount=()=>isClean()&&view?.canAppendReport()?view.doc?.numPages:undefined
 let review:PdfRedactionReview|undefined,selected=new Set<string>(),querySequence=0
 let confirming=false,redacting=false,recoverRedaction=false,recoverManual=false,reviewError=''
 function clearReview(){
  querySequence++;review=undefined;selected=new Set();confirming=false;reviewError=''
  render()
 }
 async function findRedactionCandidates(patterns:readonly RedactPattern[],signal?:AbortSignal){
  const canFind=()=>isClean()&&!redacting&&!!copies&&!copies.hasPending()
  if(!canFind())throw Error(copyText.saveFirst)
  const revision=grant.current(),sequence=++querySequence
  const result=await grant.queryRedactions(patterns,signal,language)
  signal?.throwIfAborted()
  if(sequence!==querySequence)return null
  if(grant.current()!==revision||!canFind())throw Error(copyText.searchAgain)
  review=result;selected=new Set(result.candidates.map(candidate=>candidate.id));confirming=false;reviewError=''
  render()
  return result
 }
 async function saveRedactedCopy(publisher:NonNullable<typeof copies>,input:PdfRedactedCopy) {
  const base=grant.current(),signal=browserActions.signal
  const locale=prefs?.language==='en'?'en':'zh'
  const name=copyName(documentName(),'document','pdf',locale==='en'?'-redacted':'-涂黑副本')
  const destination=workspaceCopies
   ?await confirmWorkspaceCopy(name,{locale,signal,request:grant.workspaceRequest,fileId}):{name}
  if(!destination)return null
  signal.throwIfAborted()
  if(base!==grant.current()||editor?.status!=='ready'||('ids' in input&&!isClean())){
   throw Error(locale==='en'?'The PDF changed. Review the redactions again.':'PDF 状态已变化，请重新核对涂黑标记。')
  }
  return publisher.redact(input,signal,{
   name:destination.name===name?name:copyName(destination.name,'document'),folderId:destination.folderId,
  })
 }
 async function publishRedaction(){
  if(!copies||redacting||!review)return
  if(!recoverRedaction){
   if(!confirming||!selected.size||review.truncated||copies.hasPending())return
   if(!isClean()||review.revision!==grant.current().revision){
    reviewError=copyText.changed;confirming=false;render();return
   }
  }
  redacting=true;reviewError='';render()
  try{
   const ok=recoverRedaction?await copies.confirm(browserActions.signal):await saveRedactedCopy(copies,{patterns:review.patterns,ids:[...selected]})
   if(ok===null)return
   if(!ok)reviewError=copyText.failed
   else{recoverRedaction=false;clearReview()}
  }catch(error){
   recoverRedaction=copies.hasPending()
   reviewError=recoverRedaction&&error instanceof TypeError?copyText.pending:error instanceof Error?error.message:copyText.failed
  }finally{
   redacting=false;confirming=false
   if(!disposed)render()
  }
 }
 async function publishManualRedaction(regions:RedactionInput[]){
  if(!copies||redacting||disposed)throw Error(copyText.failed)
  if(!recoverManual&&(review||copies.hasPending()))throw Error(copyText.clearFirst)
  redacting=true
  try{
   const ok=recoverManual?await copies.confirm(browserActions.signal):await saveRedactedCopy(copies,{regions})
   if(ok===null)return false
   if(!ok)throw Error(copyText.failed)
   recoverManual=false
   return true
  }catch(error){
   recoverManual=copies.hasPending()
   if(recoverManual&&error instanceof TypeError)throw Error(copyText.pending)
   throw error
  }finally{
   redacting=false
   if(!disposed)render()
  }
 }
 const editorId=crypto.randomUUID(),conversationId=new URLSearchParams(location.search).get('channel')||undefined
 const onLifecycle=(next:PdfHostLifecycle|null)=>{
  editor=next
  if(!next)return
  const state=next.status==='ready'||next.status==='password'?'ready':next.status==='loading'?'rendering':'error'
  if(state!==loading){loading=state;reportDocumentLoading(state)}
 }
 const beforeUnload=(event:BeforeUnloadEvent)=>{
  const state=editor?.state()
  if(state?.dirty||state?.blocked||redacting||recoverRedaction||recoverManual||ribbonBusy||ribbonPending){event.preventDefault();event.returnValue=''}
 }
 function cleanup(){
  if(disposed)return
  disposed=true
  browserActions.abort()
  unsubscribeSaveShortcuts()
  window.removeEventListener('beforeunload',beforeUnload)
  closeHandoff();assistant?.dispose();root.unmount();realtime?.dispose();grant.dispose()
 }
 window.addEventListener('beforeunload',beforeUnload)
 window.addEventListener('pagehide',cleanup,{once:true})
 installEditorCloseLifecycle(window,createEditorCloseLifecycle({
  state:()=>{
   const state=editor?.state()??{dirty:false,blocked:loading==='reading'}
   return {...state,blocked:state.blocked||redacting||recoverRedaction||recoverManual||ribbonBusy||ribbonPending}
  },
  waitForSave:()=>editor?.waitForSave?.(),
  save:()=>editor?.saveForClose()??Promise.resolve(false),
  release:async()=>{},cleanup,
  ...editorCloseDialogs(window,language,()=>grant.path.split('/').at(-1)!),
 }))
 let captured:AnalysisTargetCapture|undefined,applied:{id:string;matches:()=>boolean}|undefined
 const target:AnalysisDocumentTarget={
  fileId,format:'pdf',
  capture(){
   if(disposed||!view?.canAppendReport())throw Error('Save or discard PDF changes first.')
   applied=undefined
   return captured=Object.freeze({token:crypto.randomUUID(),fileId,format:'pdf',baseRevision:grant.current().revision})
  },
  async apply(capture,content,_artifact,authorized){
   if(disposed||capture!==captured||capture.baseRevision!==grant.current().revision||!authorized()||content.kind!=='text')throw Error('PDF insertion unavailable')
   captured=undefined
   const measure=document.createElement('canvas').getContext('2d')!
   measure.font='11px sans-serif'
   const lines=content.text.replace(/\r\n?/g,'\n').replace(/\t/g,'    ').split('\n').flatMap(line=>{
    const wrapped:string[]=[]
    let part=''
    for(const ch of line){
     if(part&&measure.measureText(part+ch).width>500){wrapped.push(part);part=''}
     part+=ch
    }
    return [...wrapped,part]
   })
   const sections=Array.from({length:Math.ceil(lines.length/47)},(_,i)=>lines.slice(i*47,(i+1)*47).join('\n').trimEnd()).filter(section=>section.trim())
   if(sections.length>MAX_PDF_DRAFT_BLANK_PAGES)throw Error('PDF report exceeds the page limit')
   const matches=view?.appendReport(sections)
   if(!matches)throw Error('PDF draft changed or report cannot be appended')
   const applicationId=crypto.randomUUID()
   applied={id:applicationId,matches}
   return {status:'applied_uncommitted',applicationId}
  },
  async save(applicationId,authorized){
   const application=applied,before=grant.current(),doc=view?.doc
   const check=()=>!disposed&&authorized()&&!!application&&applied===application&&view?.doc===doc&&application.matches()&&grant.current()===before
   if(application?.id!==applicationId||!check())return {status:'not_confirmed',reason:'newer_edits'}
   if(!await view?.saveReport(check))return {status:'not_confirmed',reason:'unknown'}
   const receipt=grant.current()
   if(receipt===before||!authorized())return {status:'not_confirmed',reason:'unknown'}
   applied=undefined
   return {status:'saved',applicationId,receipt}
  },
  dispose(){captured=undefined;applied=undefined},
 }
 const insertActions={
  list_inserted_text:listInsertedTextTool,edit_inserted_text:editInsertedTextTool,
  move_inserted_text:moveInsertedTextTool,delete_inserted_text:deleteInsertedTextTool,
 }
 const annotationActions={
  read_annotations:readAnnotations,add_note:addNoteTool,reply_note:replyNoteTool,
  edit_note:editNoteTool,delete_note:deleteNoteTool,delete_markup:deleteMarkupTool,
 }
 const textToolNames=new Set(['search_text','find_sensitive_info','markup_text','edit_text','edit_block','move_text_block','insert_text',...Object.keys(insertActions),...Object.keys(annotationActions)])
 const stampTools=new Set(['set_watermark','set_header_footer'])
 const imageBakeTools=new Set(['flip_image','crop_image','set_image_opacity','remove_image_background'])
 const imageTools=new Set(['list_page_images','insert_image','transform_image','rotate_image','replace_image','delete_image',...imageBakeTools])
 const readTools=new Set(['read_pages','goto_page','search_text','find_sensitive_info','read_annotations','list_form_fields','get_outline'])
 const pdfSkill:AgentSkill={
  id:'native-pdf',
  systemPrompt:'Find passages with search_text and read the relevant pages before answering. When the user refers to selected text, use the supplied selection as the target unless the user asks for a wider scope. Page numbers follow the current visible order except apply_ops, list_form_fields and insert_blank_page, which use original page numbers. Cite document passages using current visible page numbers as [p.N](pdfnav://page/N). goto_page changes only the view.',
  tools:[
   {name:'read_pages',description:'Read text on one or more visible PDF pages, up to 10 pages. Scan-only pages use OCR when local recognition is available.',inputSchema:{type:'object',properties:{start:{type:'integer',minimum:1},end:{type:'integer',minimum:1}},required:['start']}},
   {name:'goto_page',description:'Navigate to a visible PDF page.',inputSchema:{type:'object',properties:{page:{type:'integer',minimum:1}},required:['page']}},
   ...AGENT_TOOLS.filter(tool=>textToolNames.has(tool.name)).map(tool=>tool.name==='find_sensitive_info'?{
    ...tool,description:'Find sensitive information in extracted PDF text. Returns matches with visible page numbers. No OCR is performed.'+(copies?' Use mark=true to open the candidate review on the saved PDF. Only the user can confirm permanent redaction to a separate copy.':''),
    inputSchema:{type:'object',additionalProperties:false,properties:{patterns:{type:'array',uniqueItems:true,items:{type:'string',enum:[...REDACT_PATTERNS]}},...(copies?{mark:{type:'boolean'}}:{})}},
   }:tool),
   ...AGENT_TOOLS.filter(tool=>tool.name==='insert_blank_page'||tool.name==='get_outline'),
   ...AGENT_TOOLS.filter(tool=>tool.name==='replace_pages').map(tool=>({
    ...tool,description:'Replace the selected saved PDF pages with all pages of a PDF chosen and confirmed by the user. Use a 1-based range such as "1-3,5". Requires a clean editor and saves a new revision. Re-read the new page order after success.',
   })),
   ...AGENT_TOOLS.filter(tool=>tool.name==='set_page_size'||tool.name==='crop_pages').map(tool=>({
    ...tool,description:(tool.name==='crop_pages'
     ?'Crop selected saved PDF pages to the kept fractions from the displayed top-left corner. Hidden content remains; this is not redaction.'
     :'Resize all saved PDF pages to a paper preset or width and height in points, scaling content to fit.')
     +' Requires a clean editor and user confirmation. Saves a new revision; re-read the updated pages after success.',
   })),
   ...AGENT_TOOLS.filter(tool=>imageTools.has(tool.name)).map(tool=>{
    if(tool.name!=='insert_image'&&tool.name!=='replace_image')return tool
    return {...tool,description:tool.description+' If the user wants to use a current attached image, pass its listed attachment:// reference as url; no image search or generation is needed.',
     inputSchema:{...tool.inputSchema,properties:{...(tool.inputSchema.properties as Record<string,unknown>),url:{type:'string',description:'Current message image attachment reference, or a direct image URL from image_search or generate_image.'}}}}
   }),
   ...AGENT_TOOLS.filter(tool=>stampTools.has(tool.name)).map(tool=>({
    ...tool,description:tool.name==='set_watermark'
     ?'Draft a managed watermark on every page. Pass empty text to clear a managed watermark. The change takes effect on save.'
     :'Draft a managed header and footer on every page. Text accepts {page} and {total}. Set page_number for page numbers in the footer center. Empty slots and page_number false clear the managed header and footer. The change takes effect on save.',
   })),
   ...AGENT_TOOLS.filter(tool=>tool.name==='apply_ops'||tool.name==='list_form_fields').map(tool=>({
    ...tool,description:tool.name==='apply_ops'
     ?tool.description.replace("Page numbers are the document's 1-based numbers like every other tool","Use original 1-based page numbers, even after an unsaved reorder")
     :tool.description+' Page numbers refer to original positions before unsaved reorders.',
   })),
   ...AGENT_TOOLS.filter(tool=>tool.name==='add_form_mark'),
  ],
  buildContext(){
   const current=view
   if(!current?.doc||current.pages[current.currentPage-1]===undefined)return ''
   const context=`The user is viewing visible page ${current.currentPage} of ${current.pages.length}.`+
    (current.editRestriction?` The current PDF is read only: ${current.editRestriction}. Explain the restriction if asked to edit it.`:'')
   return context
  },
  async executeTool(call,signal){
   const current=view,doc=current?.doc
   const invalid=(output:string)=>({output,summary:call.name,isError:true,mutated:false})
   if(!current||!doc)return invalid('The PDF is not ready.')
   if(current.editRestriction&&(!readTools.has(call.name)||call.name==='find_sensitive_info'&&call.input.mark===true))return invalid(current.editRestriction)
   const samePages=()=>view?.doc===doc&&view.pages===current.pages
   if(call.name==='find_sensitive_info'){
    const {patterns,mark}=call.input
    if(Object.keys(call.input).some(key=>key!=='patterns'&&(key!=='mark'||!copies))||
     mark!==undefined&&typeof mark!=='boolean'||
     patterns!==undefined&&(!Array.isArray(patterns)||patterns.some(value=>!REDACT_PATTERNS.includes(value as RedactPattern))))return invalid('Use only the offered sensitive information search options.')
    const requested=Array.isArray(patterns)&&patterns.length?[...new Set<RedactPattern>(patterns)]:REDACT_PATTERNS
    if(mark===true){
     try{
      const result=await findRedactionCandidates(requested,signal)
      if(!result)return invalid('Another redaction review replaced this request.')
      return {output:`Opened review with ${result.candidates.length} candidate(s). ${result.truncated?'The list is incomplete; narrow the search before creating a copy. ':'Only the user can approve and generate a separate redacted copy. '}No redaction has been applied.`,summary:'Review sensitive information',mutated:false}
     }catch(error){signal?.throwIfAborted();return invalid(error instanceof Error?error.message:'Could not locate redaction candidates.')}
    }
    const index=await current.sourceTextIndex()
    signal?.throwIfAborted()
    if(!index||!samePages())return invalid('The PDF changed. Read the current pages again.')
    const matches=findPatternsInIndex(current.pages.map(i=>index[i]??{text:'',lower:'',items:[]}),requested)
    const lines=matches.slice(0,60).map(hit=>`Page ${hit.pageIndex+1} [${hit.pattern}]: ${hit.text.replace(/\s+/g,' ')}`)
    if(matches.length>60)lines.push('Only the first 60 matches are shown.')
    return {output:(lines.join('\n')||'No matches found.')+'\nSearched extracted text only. No OCR or redactions were applied.',summary:'Find sensitive information',mutated:false}
   }
   if(call.name==='replace_pages'){
    const pages=parsePdfPageRanges(call.input.pages,doc.numPages)
    if(!pages||Object.keys(call.input).length!==1)return invalid('Select existing pages using a range such as 1-3,5.')
    if(!current.canAppendReport())return invalid('Save or discard PDF changes before replacing pages.')
    const revision=grant.current()
    const check=()=>!disposed&&!signal?.aborted&&view?.doc===doc&&grant.current()===revision
    const pickerSignal=signal?AbortSignal.any([signal,browserActions.signal]):browserActions.signal
    const source=await selectReplacementPdf(pages,pickerSignal,prefs?.language,pickPageWorkspaceSource)
    pickerSignal.throwIfAborted()
    if(!source)return invalid('The user canceled PDF page replacement.')
    if(!await view?.savePageRewrite(()=>grant.writer.replacePages(pages,source,check,signal),check))return invalid('PDF page replacement was not confirmed. Check the editor save status before retrying.')
    return {output:'Replaced the selected pages and saved a new revision. Re-read the updated page order.',summary:'Replace PDF pages',mutated:true}
   }
   if(call.name==='crop_pages'||call.name==='set_page_size'){
    const crop=call.name==='crop_pages',input=call.input
    let operation:PdfPageGeometryOperation,paperLabel:string|undefined
    try{
     const keys=Object.keys(input)
     if(keys.some(key=>!(crop?['pages','left','top','right','bottom']:['preset','width','height']).includes(key)))throw Error('Invalid fields')
     if(!crop&&input.preset!==undefined&&(input.width!==undefined||input.height!==undefined))throw Error('Choose one paper size')
     const preset=PDF_PAPER_SIZES.find(size=>size.label.toLowerCase()===String(input.preset).toLowerCase())
     paperLabel=preset?.label
     if(!crop&&input.preset!==undefined&&!preset)throw Error('Unknown paper size')
     operation=validatePdfPageOperations([crop
      ?{op:'cropPages',pages:parsePdfPageRanges(input.pages,doc.numPages),left:input.left,top:input.top,right:input.right,bottom:input.bottom}
      :{op:'setPageSize',width:preset?.width??input.width,height:preset?.height??input.height}],doc.numPages)[0] as PdfPageGeometryOperation
    }catch{return invalid('Invalid PDF page geometry. Choose a paper preset or both dimensions in points; use a smaller kept rectangle and valid page range for cropping.')}
    if(!current.canAppendReport())return invalid('Save or discard PDF changes before changing page geometry.')
    const revision=grant.current()
    const check=()=>!disposed&&!signal?.aborted&&view?.doc===doc&&grant.current()===revision
    if(!check())return invalid('The PDF is no longer current.')
    const en=prefs?.language==='en'
    let message:string
    if(operation.op==='cropPages'){
     const percent=new Intl.NumberFormat(en?'en':'zh',{style:'percent',maximumSignificantDigits:15})
     const [left,top,right,bottom]=[operation.left,operation.top,operation.right,operation.bottom].map(value=>percent.format(value))
     const pages=operation.pages.join(en?', ':'、')
     message=en
      ?`Crop ${operation.pages.length===1?'page':'pages'} ${pages} (keep left ${left}, top ${top}, right ${right}, bottom ${bottom}) and save a new revision? Hidden content will remain in the PDF.`
      :`裁剪第 ${pages} 页（保留区域：左 ${left}，上 ${top}，右 ${right}，下 ${bottom}）并保存新版本？隐藏内容仍会保留。`
    }else{
     const dimensions=`${operation.width} × ${operation.height} ${en?'pt':'磅'}`
     const size=paperLabel?`${paperLabel} (${dimensions})`:dimensions
     message=en?`Resize all pages to ${size} and save a new revision?`:`将所有页面调整为 ${size} 并保存新版本？`
    }
    if(!window.confirm(message))return invalid('The user canceled the PDF page adjustment.')
    if(!await view?.savePageRewrite(()=>grant.writer.pageGeometry(operation,check,signal),check))return invalid('The page adjustment was not confirmed. Check the editor save status before retrying.')
    return {output:crop?'Cropped the selected pages and saved a new revision. Hidden content remains.':'Resized all pages and saved a new revision.',summary:call.name,mutated:true}
   }
   if(imageTools.has(call.name)){
    const revision=grant.current(),url=call.input.url
    const attachedImage=typeof url==='string'?resolveTurnImageAttachment(url,signal):undefined
    if(call.name==='insert_image'||call.name==='replace_image'){
     if(typeof url!=='string'||url.length>8192)return invalid('Use an image reference from the current message or an HTTP image URL.')
     if(url.startsWith('attachment://')&&!attachedImage)return invalid('This image reference is unavailable. Use an attachment from the current message.')
     if(!attachedImage&&!/^https?:\/\//.test(url))return invalid('Use an image reference from the current message or an HTTP image URL.')
    }
    const stillCurrent=()=>!signal?.aborted&&samePages()&&grant.current()===revision
    const canEdit=()=>stillCurrent()&&!!view?.canEdit()
    const original=(ref:PageImageRef)=>({...ref,pageIndex:current.pages[ref.pageIndex]!})
    let refs:PageImageRef[]=[]
    const savedRefs=new Map<PageImageRef,{number:number;rotation:number}>()
    const checkTarget=(ref:PageImageRef)=>{
     if(!canEdit()||refs.filter(item=>item.pageIndex===ref.pageIndex&&item.rect.every((value,index)=>Math.abs(value-ref.rect[index]!)<=2)).length!==1)
      throw Error('The image position is ambiguous or the PDF changed.')
     return original(ref)
    }
    const deps={
     readOnly:()=>!canEdit(),pageCount:()=>current.pages.length,isDeleted:()=>false,
     pageGeom:(page:number)=>view?.pageGeom(current.pages[page]!)??null,
     async listImages(){
      const images=await grant.listImages(signal),geometries=new Map<number,Awaited<ReturnType<typeof doc.getPage>>>()
      refs=[]
      savedRefs.clear()
      for(const image of images){
       const pageIndex=current.pages.indexOf(image.page-1)
       if(pageIndex<0)continue
       const saved=geometries.get(image.page)??await doc.getPage(image.page)
       geometries.set(image.page,saved)
       const [x0,y0,x1,y1]=saved.view
       const geom={x0,y0,pw:(x1-x0)*saved.userUnit,ph:(y1-y0)*saved.userUnit,userUnit:saved.userUnit,rot:saved.rotate}
       const a=viewToPdf(geom,image.x,image.y),b=viewToPdf(geom,image.x+image.width,image.y+image.height)
       const ref:PageImageRef={pageIndex,rect:[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])],aboveText:image.layer==='above_text'}
       refs.push(ref)
       savedRefs.set(ref,{number:image.image_number,rotation:saved.rotate})
      }
      if(!stillCurrent())throw Error('The PDF changed during image lookup.')
      return refs
     },
     isImageClaimed:(ref:PageImageRef)=>!!view?.existingImageApi.isImageClaimed(original(ref)),
     transformImage(...[ref,...args]:Parameters<PdfAssistantView['existingImageApi']['transformImage']>){view!.existingImageApi.transformImage(checkTarget(ref),...args)},
     replaceImage(ref:PageImageRef,png:string){view!.existingImageApi.replaceImage(checkTarget(ref),png)},
     deleteImage(ref:PageImageRef){view!.existingImageApi.deleteImage(checkTarget(ref))},
     searchIndex(){
      const index=current.searchIndex()
      return index?.then(pages=>current.pages.map(page=>pages[page]??{text:'',lower:'',items:[]}))??null
     },
     isImageAttachment:(reference:string)=>reference===url&&!!attachedImage,
     async fetchImage(url:string){
      try{
       if(!canEdit())return null
       const image=url.startsWith('attachment://')
        ?attachedImage&&await normalizePdfGeneratedImage(attachedImage,signal)
        :await assistant?.mediaApi.fetchImage(url,signal)
       if(!canEdit()||!image||(image.mime!=='image/png'&&image.mime!=='image/jpeg'))return null
       const header=inspectPdfImageDraftBytes({base64:image.base64,mime:image.mime})
       const bytes=Uint8Array.from(header.bytes)
       const canvas=await fileToCanvas(new File([bytes],'image',{type:image.mime}),2400)
       const png=canvas?.toDataURL('image/png').split(',')[1]
       if(!canEdit()||!canvas||!png)return null
       inspectPdfImageDraftBytes({base64:png,mime:'image/png'})
       return {png,width:canvas.width,height:canvas.height}
      }catch{signal?.throwIfAborted();return null}
     },
     insertImage(...[page,...args]:Parameters<PdfAssistantView['insertImage']>){view!.insertImage(current.pages[page]!,...args)},
     gotoPage(page:number){if(!canEdit())return false;view!.gotoPage(page);return true},
    }
    try{
     if(call.name==='list_page_images')return await listPageImagesTool(deps,call.input)
     if(imageBakeTools.has(call.name)){
      const {page,image_number,...input}=call.input
      if(!canEdit()||typeof page!=='number'||!Number.isSafeInteger(page)||page<1||page>current.pages.length||
        typeof image_number!=='number'||!Number.isSafeInteger(image_number)||image_number<1)return invalid('Invalid page or image number.')
      const geom=deps.pageGeom(page-1)
      if(!geom)return invalid('The PDF page is not ready.')
      const onPage=sortImageRefs((await deps.listImages()).filter(ref=>ref.pageIndex===page-1),geom)
      const ref=onPage[image_number-1]
      if(!ref||deps.isImageClaimed(ref))return invalid('The image is missing or already has a draft.')
      const target=checkTarget(ref),saved=savedRefs.get(ref)!
      const turns=((geom.rot-saved.rotation)%360+360)%360/90
      const operation={...input,op:call.name,page:target.pageIndex+1,image_number:saved.number} as PdfHostImageBake
      if(operation.op==='flip_image'&&turns%2&&(operation.axis==='horizontal'||operation.axis==='vertical'))
       operation.axis=operation.axis==='horizontal'?'vertical':'horizontal'
      if(operation.op==='crop_image'&&turns){
       const sides=['top','right','bottom','left'] as const
       for(const [i,side] of sides.entries()){
        const value=input[sides[(i+turns)%4]!]
        if(value===undefined)delete operation[side]
        else operation[side]=value as number
       }
      }
      const prior=view!.imageBakes()
      await grant.previewImageBakes([...prior,operation],signal)
      const next=view?.imageBakes()
      if(!canEdit()||deps.pageGeom(page-1)?.rot!==geom.rot||deps.isImageClaimed(ref)||
       next?.length!==prior.length||next.some((item,i)=>item!==prior[i])||!view!.queueImageBake(target,operation))
       return invalid('The PDF changed during image validation.')
      return {output:`Image ${image_number} on page ${page} has a pending ${call.name} edit. Save to apply it.`,summary:call.name,mutated:true}
     }
     const tool=call.name==='insert_image'?insertImageTool:call.name==='transform_image'?transformImageTool:
      call.name==='rotate_image'?rotateImageTool:call.name==='replace_image'?replaceImageTool:deleteImageTool
     return await tool(deps,call.input,signal)
    }catch{
     signal?.throwIfAborted()
     return invalid('The image could not be read or uniquely edited. Read the current pages again.')
    }
   }
   if(call.name==='get_outline'){
    signal?.throwIfAborted()
    return getOutlineTool(current.batchApi)
   }
   if(call.name==='add_form_mark'){
    const revision=grant.current()
    const canEdit=()=>!signal?.aborted&&samePages()&&grant.current()===revision&&!!view?.canEdit()
    if(!canEdit())return invalid('The PDF cannot accept a draft right now.')
    return current.addFormMark(call.input,signal,canEdit)
   }
   if(stampTools.has(call.name)){
    signal?.throwIfAborted()
    if(!current.canEdit())return invalid('The PDF cannot accept a draft right now.')
    let operation
    try{operation=validatePdfStampOperation({...call.input,op:call.name})}
    catch{return invalid('Invalid watermark or header/footer parameters.')}
    const {op,...input}=operation
    const previous=current.stampApi.stamps()
    const isWatermark=op==='set_watermark'
    const clear=operation.op==='set_watermark'?!operation.text:!operation.page_number&&
     ![operation.header_left,operation.header_center,operation.header_right,operation.footer_left,operation.footer_center,operation.footer_right].some(Boolean)
    if(clear){
     current.stampApi.setStamps({
      wm:isWatermark?null:previous?.wm??null,hf:isWatermark?previous?.hf??null:null,
      clearWatermark:isWatermark||previous?.clearWatermark,clearHeaderFooter:!isWatermark||previous?.clearHeaderFooter,
     })
     return {output:'Removal of the managed '+(isWatermark?'watermark':'header/footer')+' is queued. Save to apply it.',summary:call.name,mutated:true}
    }
    const deps={
     readOnly:()=>!current.canEdit(),stamps:()=>previous,
     setStamps(cfg:ReturnType<typeof current.stampApi.stamps>){
      if(cfg)current.stampApi.setStamps({...cfg,
       clearWatermark:!isWatermark&&previous?.clearWatermark,clearHeaderFooter:isWatermark&&previous?.clearHeaderFooter,
      })
     },
    }
    const result=(isWatermark?setWatermarkTool:setHeaderFooterTool)(deps,input)
    return {...result,output:result.output.replace('the user saves with ⌘S','save to apply')}
   }
   if(call.name==='insert_blank_page'){
    signal?.throwIfAborted()
    return insertBlankPageTool({...current.batchApi,readOnly:()=>!current.canEdit()},call.input,signal)
   }
   if(call.name==='apply_ops'||call.name==='list_form_fields'){
    const revision=grant.current()
    const stillCurrent=()=>!signal?.aborted&&samePages()&&grant.current()===revision
    if(call.name==='apply_ops')return applyOpsTool({...current.batchApi,
     readOnly:()=>!stillCurrent()||!view?.canEdit(),
    },call.input)
    signal?.throwIfAborted()
    const result=await listFormFields(current.batchApi)
    return stillCurrent()?result:invalid('The PDF changed. Read the form fields again.')
   }
   if(textToolNames.has(call.name)){
    const writing=!['search_text','list_inserted_text','read_annotations'].includes(call.name),revision=grant.current()
    signal?.throwIfAborted()
    if(writing&&!current.canEdit())return invalid('The PDF cannot accept a draft right now.')
    const canEdit=()=>!signal?.aborted&&samePages()&&grant.current()===revision&&!!view?.canEdit()
    const visible={readOnly:()=>!canEdit(),pageCount:()=>current.pages.length,isDeleted:()=>false,
     pageGeom:(page:number)=>view?.pageGeom(current.pages[page]!)??null,
     gotoPage(page:number){if(!samePages())return false;view!.gotoPage(page);return true},
    }
    if(Object.hasOwn(insertActions,call.name)){
     const api=current.textInsertApi
     const textInserts=()=>api.textInserts().flatMap(item=>{
      const pageIndex=current.pages.indexOf(item.input.pageIndex)
      return pageIndex<0?[]:[{...item,input:{...item.input,pageIndex}}]
     })
     return insertActions[call.name as keyof typeof insertActions]({...api,...visible,textInserts},call.input)
    }
    const index=await current.searchIndex()
    signal?.throwIfAborted()
    if(!index||!samePages())return invalid('The PDF changed. Read the current pages again.')
    const pages=current.pages.map(i=>index[i]??{text:'',lower:'',items:[]})
    const deps={...visible,searchIndex:()=>Promise.resolve(pages),editFonts:current.textInsertApi.editFonts}
    if(Object.hasOwn(annotationActions,call.name)){
     const original=(page:number)=>current.pages[page]!
     const check=()=>{
      signal?.throwIfAborted()
      if(!samePages()||grant.current()!==revision||(writing&&!canEdit()))throw Error('The PDF changed before the annotation action could finish.')
     }
     const api:PdfAssistantView['annotationApi']={
      async annotationsOn(page){
       check()
       const result=await view!.annotationApi.annotationsOn(original(page))
       check()
       return result
      },
      async findNoteRoot(page,key){
       check()
       const result=await view!.annotationApi.findNoteRoot(original(page),key)
       check()
       return result
      },
      addNote(page,...args){check();return view!.annotationApi.addNote(original(page),...args)},
      replyToThread(page,...args){check();view!.annotationApi.replyToThread(original(page),...args)},
      editNote(page,...args){check();view!.annotationApi.editNote(original(page),...args)},
      deleteNoteThread(page,...args){check();view!.annotationApi.deleteNoteThread(original(page),...args)},
     }
     return annotationActions[call.name as keyof typeof annotationActions]({...deps,...api,
      deleteMarkups(page,keys){check();return view!.deleteMarkups(original(page),keys,check)},
     },call.input,signal)
    }
    if(call.name==='search_text')return searchText(deps,call.input)
    if(call.name==='insert_text')return insertTextTool({...deps,
     insertText(input){
      if(!canEdit())return {error:'The PDF changed before the text could be inserted.'}
      return view!.textInsertApi.insertText({...input,pageIndex:current.pages[input.pageIndex]!})
     },
    },call.input,signal)
    if(call.name==='move_text_block')return moveTextBlockTool({...deps,
     moveTextBlock(page,block,delta){
      if(!canEdit())return Promise.resolve({reason:'The PDF changed before the move could be validated.'})
      return view!.moveTextBlock(current.pages[page]!,block,delta,input=>grant.validateTextEdit(input,signal),canEdit)
     },
    },call.input)
    if(call.name==='edit_text'||call.name==='edit_block')return (call.name==='edit_block'?editBlock:editText)({...deps,
     editText(edit){
      if(!canEdit())return Promise.resolve('The PDF changed before the edit could be validated.')
      return view!.editText({...edit,pageIndex:current.pages[edit.pageIndex]!},input=>grant.validateTextEdit(input,signal),canEdit)
     },
    },call.input)
    return markupText({...deps,
     addMarkup(type,page,rects,color){
      signal?.throwIfAborted()
      if(!canEdit())throw Error('The PDF changed before the annotation could be added.')
      view!.addMarkup(type,current.pages[page]!,rects,color)
     },
    },call.input)
   }
   const {start,page,end}=(call.input??{}) as {start?:number;page?:number;end?:number}
   const first=call.name==='goto_page'?page:start,last=call.name==='goto_page'?page:end??start
   if(first===undefined||last===undefined||!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first||last-first>=10||last>current.pages.length)return invalid('Invalid visible PDF page range.')
   signal?.throwIfAborted()
   if(call.name==='goto_page'){
    current.gotoPage(first)
    return {output:'Navigated to page '+first,summary:'Go to page '+first,mutated:false}
   }
   if(call.name!=='read_pages')return invalid('Unavailable PDF tool.')
   const output=[]
   for(let n=first;n<=last;n++){
    const original=current.pages[n-1]!
    const content=original<doc.numPages?await (await doc.getPage(original+1)).getTextContent():undefined
    let text=content?.items.flatMap(item=>'str' in item?[item.str+(item.hasEOL?'\n':' ')]:[]).join('').trim()??'(unsaved blank page)'
    if(content&&isScannedText(text)){
     const recognized=await current.recognizeText(original,signal).catch(()=>null)
     if(recognized?.trim())text='(recovered by OCR; may contain recognition errors)\n'+recognized
     else if(!text)text='(no extractable text; OCR did not return text)'
    }
    signal?.throwIfAborted()
    if(!samePages())return invalid('The PDF changed. Read the current pages again.')
    output.push(`[Page ${n}]\n`+text.slice(0,8000))
   }
   return {output:output.join('\n\n'),summary:`Read pages ${first}-${last}`,mutated:false}
  },
 }
 const skill:AgentSkill={
  ...pdfSkill,
  get tools(){
   if(!view?.editRestriction)return pdfSkill.tools
   return pdfSkill.tools.filter(tool=>readTools.has(tool.name)).map(tool=>tool.name==='find_sensitive_info'?{
    ...tool,description:'Find sensitive information in extracted PDF text without marking or changing the PDF.',
    inputSchema:{type:'object',additionalProperties:false,properties:{patterns:{type:'array',uniqueItems:true,items:{type:'string',enum:[...REDACT_PATTERNS]}}}},
   }:tool)
  },
 }
 function selectedVisiblePages(current:PdfAssistantView){
  return current.selection?.pages.map(page=>current.pages.indexOf(page)+1).sort((a,b)=>a-b)??[]
 }
 function visibleSelection(current:PdfAssistantView){
  const pages=selectedVisiblePages(current)
  const page=pages[0]??0
  return current.selection&&page>0?{page,lastPage:pages.at(-1)??page,text:current.selection.text}:null
 }
 function captureSelection(t:Parameters<typeof pdfSelectionQuote>[1]){
  const selection=view&&visibleSelection(view)
  if(!selection?.text.trim()||!view)return null
  const pages=selectedVisiblePages(view)
  const where=pages.length===1?`visible page ${pages[0]}`:`visible pages ${pages.join(', ')}`
  const text=selection.text.length>12_000?`${selection.text.slice(0,12_000)}…`:selection.text
  return {quote:pdfSelectionQuote(selection,t),context:`The user has selected the following text on ${where}:\n"""\n${text}\n"""`}
 }
 function Dock({value}:{value:PdfAssistantView}){
  const {t}=useI18n()
  const selection=visibleSelection(value)
  useLayoutEffect(()=>{view=value;return()=>{view=undefined}},[value])
  const citationPage=(href:string)=>{
   const page=parsePdfNavHref(href)
   return page!==null&&Number.isSafeInteger(page)&&page>=1&&page<=value.pages.length?page:null
  }
  return assistant?.available?<SharedEditorAssistant assistant={assistant} lang={prefs?.language??'zh'} dock={value} getSelection={()=>captureSelection(t)}
   selectionHint={selection&&<PdfSelectionHint selection={selection} onClear={value.clearSelection}/>} emptyActions={<div className="ai-quick-actions">
   <button type="button" className="ai-quick-btn" onClick={()=>value.runPreset(t(value.selection?'aiQuickSummarySelPrompt':'aiQuickSummaryPrompt'))}>{t('aiQuickSummary')}</button>
   <button type="button" className="ai-quick-btn" onClick={()=>value.runPreset(t(value.selection?'aiQuickKeyPointsSelPrompt':'aiQuickKeyPointsPrompt'))}>{t('aiQuickKeyPoints')}</button>
  </div>} preset={value.preset} onPresetHandled={value.onPresetHandled} onMovePanel={side=>appearance.movePanel(side,assistant?.sessionProof)} widthKey="dyoffice:native-pdf:ai-panel-width" imageAttachmentReferences onLocalEditDone={()=>{void autoSaveBlank()}} assistantNav={{
   scheme:PDF_NAV_SCHEME,accepts:href=>!!value.doc&&citationPage(href)!==null,
   onNavigate:href=>{const page=citationPage(href);if(value.doc&&page!==null)value.gotoPage(page)},
  }}/>:null
 }
 async function autoSaveBlank(){
  const base=grant.current().revision
  const check=()=>allowAutosave()&&grant.current().revision===base
  const pending=()=>editor?.status==='ready'&&editor.state().dirty&&!editor.state().blocked
  if(!check()||!pending())return
  try{if(await grant.canAutoSave()&&check()&&pending())await editor?.saveGeneratedBlank(check)}
  catch{/* Keep the dirty draft available for manual save if authority changed. */}
 }
 let notice=''
 let assistantLoadFinished=false
 const closeHandoff=mountDocumentHandoff({fileId,format:'pdf',assistant:()=>assistant??(assistantLoadFinished?null:undefined),
  pdfTools:skill.tools.map(tool=>tool.name),
  ready:()=>!disposed&&editor?.status==='ready'&&!redacting&&!ribbonBusy,
  clean:isClean,revision:()=>grant.current().revision,save:async check=>{
   if(!editor||!check()||!await editor.save())return false
   // Saving reloads the PDF. React publishes the clean lifecycle after the commit.
   for(let i=0;i<100&&!disposed;i++){
    if(editor?.status==='ready'&&!editor.state().dirty&&!editor.state().blocked)return check()
    await new Promise(resolve=>setTimeout(resolve,30))
   }
   return false
  },
 })
 let saveCopyNotice=''
 const reduceFileSize=async()=>{
  const publisher=workspaceCopies,signal=browserActions.signal
  const locale=prefs?.language==='en'?'en':'zh'
  const failure=locale==='en'?'Could not reduce this PDF.':'无法减小此 PDF 的大小。'
  if(disposed||ribbonBusy||ribbonPending||redacting||review?.candidates.length||publisher?.hasPending())throw Error(failure)
  const base=grant.current()
  const active=()=>!disposed&&grant.current()===base
  const suggested=copyName(documentStem()+'-small','document-small')
  ribbonBusy=true;ribbonError='';saveCopyNotice=''
  try{
   const destination=publisher
    ?await confirmWorkspaceCopy(suggested,{locale,signal,request:grant.workspaceRequest,fileId})
    :null
   if(publisher&&!destination)return null
   if(!active())throw Error(failure)
   const {blob,bytesBefore}=await grant.reduceSize(signal)
   if(!blob.size)return {bytesBefore,bytesAfter:bytesBefore}
   if(publisher&&destination){
    const bytes=new Uint8Array(await blob.arrayBuffer())
    const ok=await publisher.publish(bytes,{
     name:copyName(destination.name,'document-small'),folderId:destination.folderId,
    },active,signal,'save')
    if(!ok)throw Error(failure)
   }else downloadBrowserFile(new Blob([blob],{type:'application/pdf'}),suggested)
   return {bytesBefore,bytesAfter:blob.size}
  }catch(error){
   if(signal.aborted)return null
   ribbonPending=!!publisher?.hasPending()
   ribbonError=error instanceof Error?error.message:failure
   throw Error(ribbonPending
    ?(locale==='en'?'Confirm the compressed PDF copy’s save result.':'请确认压缩副本的保存结果。')
    :failure)
  }finally{
   ribbonBusy=false
   if(!disposed)render()
  }
 }
 const convertOffice=async(format:PdfConvertFormat,pdfPassword:string|undefined,draft?:PdfHostConversionDraft)=>{
  const signal=browserActions.signal,base=grant.current()
  const locale=prefs?.language==='en'?'en':'zh',zh=locale==='zh'
  const officeFormat=format==='docx'||format==='xlsx'||format==='pptx'?format:undefined
  const publisher=officeFormat?workspaceCopies:undefined
  if(disposed||ribbonBusy||ribbonPending||redacting||review?.candidates.length||publisher?.hasPending()){
   throw Error(zh?'请先完成待处理的 PDF 操作。':'Finish the pending PDF operation first.')
  }
  const active=()=>!disposed&&grant.current()===base
  ribbonBusy=true;ribbonError='';saveCopyNotice=''
  try{
   const blob=await grant.convertOffice(format,pdfPassword,signal,draft)
   signal.throwIfAborted()
   const suggested=documentStem()+'.'+format
   if(publisher&&officeFormat){
    if(blob.size<=MAX_WORKSPACE_COPY_BYTES){
     const destination=await confirmWorkspaceCopy(copyName(suggested,'document',format),{locale,signal,request:grant.workspaceRequest,fileId})
     if(!destination)return
     const bytes=new Uint8Array(await blob.arrayBuffer())
     const ok=await publisher.publish(bytes,{
      name:copyName(destination.name,'document',format),folderId:destination.folderId,format:officeFormat,
     },active,signal)
     if(!ok)throw Error('Could not publish the conversion.')
     return
    }
    const message=zh
     ?'转换结果超过工作区 32 MiB 的文件上限。要改为下载吗？'
     :'The converted file exceeds the 32 MiB workspace file limit. Download it instead?'
    if(!window.confirm(message))return
   }
   if(active())downloadBrowserFile(blob,copyName(suggested,'document',format))
  }catch(error){
   if(signal.aborted)return
   if(publisher?.hasPending()){
    ribbonPending=true
    ribbonError=error instanceof Error?error.message:String(error)
    throw Error(zh?'请确认转换副本的保存结果。':'Confirm the converted copy’s save result.')
   }
   const code=(error as {code?:string})?.code
   let message=zh?'无法转换此 PDF。':'Could not convert this PDF.'
   if(code==='PDF_COPY_RESTRICTED')message=zh?'此 PDF 限制复制内容。':'This PDF restricts copying its contents.'
   if(code==='PDF_CONVERSION_NEEDS_OCR')message=zh?'请先识别扫描件中的文字，再转换格式。':'Recognize the text in this scan before converting it.'
   if(code==='PDF_CONVERSION_NO_TEXT')message=zh?'此 PDF 没有可导出为 Markdown 的文字。':'This PDF has no text to export as Markdown.'
   if(code==='PDF_CONVERSION_LIMIT'||code==='OUTPUT_LIMIT')message=zh?'此 PDF 超出转换大小限制。':'This PDF exceeds the conversion size limit.'
   throw Object.assign(new Error(message),{code})
  }finally{
   ribbonBusy=false
   if(!disposed)render()
  }
 }
 const saveCopy: PdfHostSaveCopy = async (draft,count,modified,stamps,imageBakes)=>{
  if(disposed||ribbonBusy||ribbonPending||redacting||saveAsCopies.hasPending())return null
  const locale=prefs?.language==='en'?'en':'zh',signal=browserActions.signal
  const base=grant.current()
  ribbonBusy=true;ribbonError='';saveCopyNotice=''
  try{
   const chosen=await confirmWorkspaceCopy(documentName(),{locale,signal,request:grant.workspaceRequest,fileId})
   if(!chosen)return null
   if(disposed||base!==grant.current())throw Error('PDF copy authorization changed.')
   const name=copyName(chosen.name,'document')
   const result=await grant.writer.saveCopy(draft,count,modified,stamps,imageBakes,saveAsCopies,{name,folderId:chosen.folderId},signal)
   if(result.ok)saveCopyNotice=locale==='zh'?`已保存副本：${name}`:`Saved copy: ${name}`
   return result
  }catch(error){
   if(!saveAsCopies.hasPending())throw error
   ribbonPending=true;ribbonError=copyText.pending
   return null
  }finally{ribbonBusy=false;if(!disposed)render()}
 }
 const render=()=>root.render(<LocaleProvider initial={prefs?.language??'zh'}>
  <App hostDocumentName={documentName} hostAssistantOpenState hostOpenFile={openWorkspaceFile} hostInspectDocument={inspectDocument} hostReadingStorage={readingStorage} hostViewStateKey={fileId} hostSave={hostSave} hostSaveCopy={params.has('sourceRevision')||params.get('guest')==='1'?undefined:saveCopy} hostPageLimits={{maxPages:MAX_PDF_EDIT_PAGES,maxBlankPagesPerSave:MAX_PDF_DRAFT_BLANK_PAGES}} hostMergePdf={api.mergePdf} hostConvertOffice={convertOffice} hostReduceFileSize={reduceFileSize} hostProtectCopy={protectedCopyHost} hostOcr={grant.recognizeOcr} hostImageBakePreview={grant.previewImageBakes} hostLifecycle={onLifecycle} hostAssistant={assistant?.available?value=><Dock value={value}/>:undefined}
   hostCertificateWorkspaceIntro={workspaceCopies?(prefs?.language==='en'
    ?'Sign the saved PDF and choose where to save the copy. The certificate file and password stay in this browser.'
    :'为已保存的 PDF 签名并选择副本的保存位置。证书文件和密码仅在当前浏览器中处理。'):undefined}
   hostImageFolder={imageFolder}
   hostSavePrintSelection={!!workspaceCopies}
   hostFindSensitive={copies?findRedactionCandidates:undefined}
   hostRedact={copies?publishManualRedaction:undefined} hostRedactionPending={recoverManual?confirmSaveOutcome:undefined}
   hostReview={ribbonPending?<section className="native-pdf-redaction-review" aria-label={copyText.copyReview}>
    {ribbonError&&<p role="alert">{ribbonError}</p>}
    <button type="button" disabled={ribbonBusy} onClick={()=>{void ribbonCopy(grant.path)}}>{copyText.confirmCopy}</button>
   </section>:review&&<section className="native-pdf-redaction-review" aria-label={copyText.review}>
    <strong>{copyText.selection(selected.size,review.candidates.length)}</strong>
    <p>{copyText.searchScope}{review.unsupportedPages.length>0&&' '+copyText.unlocated(review.unsupportedPages)}</p>
    {review.truncated&&<p role="alert">{copyText.truncated}</p>}
    {review.candidates.length===0&&<p>{copyText.empty}</p>}
    <ul>{review.candidates.map(candidate=><li key={candidate.id}>
     <label><input type="checkbox" checked={selected.has(candidate.id)} disabled={redacting||recoverRedaction} onChange={event=>{
      if(event.target.checked)selected.add(candidate.id);else selected.delete(candidate.id)
      confirming=false;render()
     }}/> {copyText.page(candidate.page)}{candidate.text}</label>
     <button type="button" disabled={review?.revision!==grant.current().revision} onClick={()=>editor?.gotoPage(candidate.page)}>{copyText.showLocation}</button>
    </li>)}</ul>
    {confirming&&<p role="alert">{copyText.permanent(selected.size)}</p>}
    {reviewError&&<p role="alert">{reviewError}</p>}
    <div className="native-pdf-redaction-actions">
     {recoverRedaction
      ?<button type="button" disabled={redacting} onClick={()=>{void publishRedaction()}}>{confirmSaveOutcome}</button>
      :<button type="button" disabled={!selected.size||review.truncated||redacting} onClick={()=>{
       if(confirming)void publishRedaction();else{confirming=true;render()}
      }}>{confirming?copyText.confirm:copyText.create}</button>}
     <button type="button" disabled={redacting||recoverRedaction} onClick={clearReview}>{copyText.clear}</button>
    </div>
   </section>}
   hostPageOverlay={(page,width,height)=>{
    if(review?.revision!==grant.current().revision)return null
    const marks=review.candidates.filter(candidate=>candidate.page===page+1&&selected.has(candidate.id))
    return marks.length>0&&<svg className="native-pdf-redaction-overlay" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-label={copyText.marks}>
     {marks.map(({id,displayRect:box})=><rect key={id} x={box.left} y={box.top} width={box.width} height={box.height}/>)}
    </svg>
   }}
   hostDownloadUrl={()=>`/api/v1/files/${encodeURIComponent(fileId)}/content?revision=${encodeURIComponent(grant.current().revision)}&download=1`}/>
  {saveCopyNotice&&<div className="native-pdf-assistant-status" role="status">{saveCopyNotice}</div>}
  {notice&&<div className="native-pdf-assistant-status" role="status">{notice}</div>}
 </LocaleProvider>)
 render()
 async function creationSkill(){
  try{
   const parent=window.parent as Window&{dyofficePrepareAiDoc?:(signal?:AbortSignal,proof?:string)=>Promise<PreparedAiDocumentCreator>}
   const prepare=parent.dyofficePrepareAiDoc
   if(!prepare)return []
   const options=await grant.documentCreation(prepare)
   return [createPdfCreateDocumentSkill({...options,createDocument:createPdfDocumentCreator(options)})]
  }catch{return []}
 }
 if(params.get('guest')!=='1')void creationSkill().then(async creation=>{
  if(disposed)return
  const skills=[skill,...creation]
  if(copies){
   const copySkill=createNativePdfPageCopies(
    copies,()=>review?.candidates.length?undefined:savedPageCount(),
    ()=>!redacting&&!recoverRedaction&&!recoverManual&&!ribbonBusy&&!ribbonPending,
    (en,zh)=>window.confirm(prefs?.language==='en'?en:zh),
    signal=>pickSplitDestination(documentStem(),signal?AbortSignal.any([signal,browserActions.signal]):browserActions.signal),
   )
   skills.push({...copySkill,get tools(){return view?.editRestriction?[]:copySkill.tools}})
  }
  const result=await loadEditorAssistant({fileId,editorId,conversationId,generation:()=>1,continuationRevision:()=>isClean()?grant.current().revision:undefined},false,'pdf',new Set(skills.flatMap(item=>item.tools.map(tool=>tool.name))),skills)
  if(disposed){result.assistant?.dispose();return}
  assistantLoadFinished=true;assistant=result.assistant
  assistant?.documents.register(target)
  notice=editorAssistantNotice(result,prefs?.language??'zh')
  const channel=assistant?.channel
  if(channel)realtime=createEditorBridge({origin:location.origin,fileId,editorId,onEvent:event=>{
   if(event.type==='assistant-channels')channel.observe(event.channels)
  }})
  render()
 })
}
void mount().catch(error=>{
 reportDocumentOpenError(error)
 installEditorCloseLifecycle(window,{canClose:async()=>true,dispose:async()=>true})
 element.textContent='无法打开 PDF。'
})
