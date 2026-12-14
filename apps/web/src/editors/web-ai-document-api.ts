import {browserExportStemForSuffix} from './browser-download'
import {workbookExportCsvRequestSchema,type WorkbookExportCsvRequest,type WorkbookExportCsvResult,type WorkbookCreateDocumentRequest,type WorkbookCreateDocumentResult} from '../../../sheets/src/shared/desktop-api'

type CreateApi={createDocument:(input:WorkbookCreateDocumentRequest)=>Promise<WorkbookCreateDocumentResult>}
type CsvRequest={type:'csv';title:string;content:string}
type WorkbookCopyExtension='.xlsx'|'.xlsm'
type CsvChoice='csv'|'xlsx'|'cancel'
type DownloadPlatform={document:Pick<Document,'createElement'|'body'>;url:Pick<typeof URL,'createObjectURL'|'revokeObjectURL'>;schedule?:(callback:()=>void)=>unknown}
type CsvAction = CsvChoice | 'file'
type CsvDecision = { choice: CsvChoice; name?: string; saveToFile?: boolean }
type CsvFilePicker = (options: {
 suggestedName: string
 types: {description: string; accept: Record<string,string[]>}[]
 excludeAcceptAllOption: boolean
}) => Promise<FileSystemFileHandle>
interface CsvDialogOptions { language: string; offerXlsx: boolean; copyExtension?: WorkbookCopyExtension | undefined; offerFile?: boolean; proposedName?: string; signal: AbortSignal | undefined }

function csvTitle(title: string): string {
 return browserExportStemForSuffix(title, 'Untitled', '.csv').replace(/[.\s]+$/g, '')
}

function chooseCsvExport(message: string, {language, copyExtension, offerXlsx, offerFile, proposedName, signal}: CsvDialogOptions): Promise<CsvDecision> {
 if (signal?.aborted) return Promise.resolve({choice:'cancel'})
 const en = language === 'en'
 const dialog = document.createElement('dialog')
 dialog.className = 'web-csv-export-dialog web-ai-naming-dialog'
 const form = document.createElement('form')
 const title = document.createElement('h2')
 title.textContent = proposedName === undefined ? (en ? 'Save CSV' : '保存 CSV') : (en ? 'Export current sheet as CSV' : '导出当前工作表为 CSV')
 dialog.setAttribute('aria-label', title.textContent)
 const notice = document.createElement('p')
 notice.textContent = message
 form.append(title, notice)
 let filename: HTMLInputElement | undefined
 if (proposedName !== undefined) {
  const label = document.createElement('label')
  label.className = 'web-ai-naming-field'
  label.textContent = en ? 'File name' : '文件名'
  filename = document.createElement('input')
  filename.required = true
  filename.value = proposedName
  label.append(filename)
  form.append(label)
 }
 const actions = document.createElement('div')
 actions.className = 'web-csv-export-actions web-ai-naming-actions'
 const choices: CsvAction[] = []
 if (offerXlsx) choices.push('xlsx')
 choices.push('csv')
 if (offerFile) choices.push('file')
 choices.push('cancel')
 const labels = en
  ? {file:'Save CSV as…',xlsx:`Save as ${copyExtension}`,csv:filename ? 'Download CSV' : 'Continue as CSV',cancel:'Cancel'}
  : {file:'另存为 CSV…',xlsx:`另存为 ${copyExtension}`,csv:filename ? '下载 CSV' : '继续保存为 CSV',cancel:'取消'}
 return new Promise((resolve, reject) => {
  const finish = (choice: CsvChoice, saveToFile = false) => {
   signal?.removeEventListener('abort', cancel)
   dialog.removeEventListener('close', cancel)
   dialog.close()
   dialog.remove()
   resolve({choice, ...(saveToFile ? {saveToFile} : {}), ...(choice === 'csv' && filename ? {name:filename.value.trim()} : {})})
  }
  const cancel = () => finish('cancel')
  for (const choice of choices) {
   const button = document.createElement('button')
   const submit = choice === 'csv' || choice === 'file'
   button.type = submit ? 'submit' : 'button'
   button.value = choice
   button.textContent = labels[choice]
   if (!submit) button.onclick = () => finish(choice)
   actions.append(button)
  }
  form.onsubmit = event => {
   event.preventDefault()
   if (filename && !filename.value.trim().replace(/\.csv$/i, '').trim()) {
    filename.setCustomValidity(en ? 'Enter a file name.' : '请输入文件名。')
    filename.reportValidity()
    return
   }
   finish('csv', event.submitter instanceof HTMLButtonElement && event.submitter.value === 'file')
  }
  if (filename) filename.oninput = () => filename.setCustomValidity('')
  form.append(actions)
  dialog.append(form)
  dialog.oncancel = event => { event.preventDefault(); cancel() }
  dialog.addEventListener('close', cancel, {once:true})
  document.body.append(dialog)
  try { dialog.showModal() }
  catch (error) { dialog.remove(); reject(error); return }
  signal?.addEventListener('abort', cancel, {once:true})
  if (filename) {
   filename.focus()
   filename.setSelectionRange(0, filename.value.replace(/\.csv$/i, '').length)
  } else actions.querySelector('button')?.focus()
 })
}

export async function confirmWebCsvSave(language:string,offerCopy:boolean,signal?:AbortSignal):Promise<CsvChoice>{
 const message=language==='en'
  ? 'Keep this file in CSV format? CSV saves the current sheet’s values. Formulas, formatting, and other sheets are lost.'
  : '保留 CSV 格式？CSV 仅保存当前工作表的值，公式、格式和其他工作表会丢失。'
 return (await chooseCsvExport(message,{language,offerXlsx:offerCopy,copyExtension:'.xlsx',signal})).choice
}

export function downloadWebCsv(input:CsvRequest,platform:DownloadPlatform={document,url:URL}){
 const title=csvTitle(input.title)
 const blob=new Blob([input.content],{type:'text/csv;charset=utf-8'})
 const url=platform.url.createObjectURL(blob),anchor=platform.document.createElement('a')
 anchor.href=url;anchor.download=`${title}.csv`;anchor.hidden=true
 try { platform.document.body.append(anchor);anchor.click() }
 finally {
  anchor.remove()
  ;(platform.schedule??(callback=>setTimeout(callback,0)))(()=>platform.url.revokeObjectURL(url))
 }
}

async function saveCsvFile(
 picker: CsvFilePicker, suggestedName: string, content: string, canExport: () => boolean,
): Promise<WorkbookExportCsvResult> {
 let file: FileSystemFileHandle
 try {
  file = await picker.call(globalThis, {
   suggestedName, types:[{description:'CSV', accept:{'text/csv':['.csv']}}], excludeAcceptAllOption:true,
  })
 } catch (error) {
  if (error instanceof DOMException && error.name === 'AbortError') return {canceled:true}
  throw error
 }
 if (!canExport()) return {canceled:true}
 const stream = await file.createWritable()
 let committed = false
 try {
  if (!canExport()) return {canceled:true}
  await stream.write(content)
  if (!canExport()) return {canceled:true}
  await stream.close()
  committed = true
  return {canceled:false,path:file.name}
 } finally {
  if (!committed) await stream.abort().catch(() => {})
 }
}

export function createWebWorkbookDocumentApi<T extends CreateApi>(base:T,downloadCsv:(input:CsvRequest)=>Promise<void>,{language='zh',workbookCopyExtension,signal,canExport=()=>true,chooseCsvExport:choose=chooseCsvExport}:{language?:string;workbookCopyExtension?:()=>WorkbookCopyExtension|undefined;signal?:AbortSignal;canExport?:()=>boolean;chooseCsvExport?:typeof chooseCsvExport}={}){
 return {
  ...base,
  async exportCsv(input:WorkbookExportCsvRequest):Promise<WorkbookExportCsvResult>{
   const request=workbookExportCsvRequestSchema.parse(input)
   if(request.targetPath!==undefined)throw new Error('Desktop paths are unavailable in the Web editor.')
   const active=()=>!signal?.aborted && canExport()
   if(!active())return {canceled:true}
   const picker=(globalThis as typeof globalThis & {showSaveFilePicker?:CsvFilePicker}).showSaveFilePicker
   const warning=language==='en'
    ? `CSV loses formatting.${request.hasFormulas?' Formulas will be exported as values.':''}${request.activeSheetName?` Only the active sheet (${request.activeSheetName}) will be exported.`:''} Continue exporting CSV?`
    : `CSV 不保留格式。${request.hasFormulas?'公式将导出为计算后的数值。':''}${request.activeSheetName?`仅导出当前工作表（${request.activeSheetName}）。`:''}是否继续导出 CSV？`
   const suggested=csvTitle(request.fileName.replace(/\.csv$/i,''))+'.csv'
   const copyExtension=workbookCopyExtension?.()
   const {choice,name,saveToFile}=await choose(warning,{language,offerFile:typeof picker==='function',copyExtension,offerXlsx:!!copyExtension&&request.hasFormulas,proposedName:suggested,signal})
   if(!active()||choice==='cancel')return {canceled:true}
   if(choice==='xlsx'){
    if(!copyExtension||workbookCopyExtension?.()!==copyExtension){
     throw new Error(language==='en'?'Saving a workbook copy is no longer available.':'当前已无法另存工作簿副本。')
    }
    return {canceled:true,saveAsXlsxInstead:true}
   }
   const title=csvTitle((name??suggested).replace(/\.csv$/i,''))
   const content='\uFEFF'+request.content
   if(saveToFile && picker)return saveCsvFile(picker,title+'.csv',content,active)
   await downloadCsv({type:'csv',title,content})
   return {canceled:false,path:`${title}.csv`}
  },
 }
}
