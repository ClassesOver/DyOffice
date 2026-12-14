import {assistantHasPendingWork} from '../../../../packages/ui/src/assistant-pending-work'

/** Use the workspace tab title when the editor is embedded, including after a rename. */
export function editorDocumentName(stage:Window,fallback:()=>string){
 return stage.frameElement?.getAttribute('title')||fallback()
}

export function editorCloseDialogs(stage:Window,language:'zh'|'en',documentName:()=>string){
 const name=()=>editorDocumentName(stage,documentName)
 return {
  confirm:()=>stage.confirm(language==='en'
   ? `Save changes to “${name()}” before closing? Cancel to keep this tab open.`
   : `“${name()}”有未保存修改。保存并关闭？取消将保留此标签页。`),
  notify:()=>stage.alert(language==='en'
   ? `An operation in “${name()}” is in progress or awaiting confirmation. Check its status before closing.`
   : `“${name()}”中的操作仍在进行或结果待确认，请先核对后再关闭。`),
 }
}

/** A tab may only disappear after a confirmed save and lease release. No discard path. */
export function createEditorCloseLifecycle(options:{
 state:()=>{dirty:boolean;blocked:boolean}
 save:()=>Promise<boolean>
 waitForSave?:()=>Promise<void>|undefined
 release:()=>Promise<void>
 cleanup:()=>void
 confirm:()=>boolean
 notify:()=>void
 setClosing?:(closing:boolean)=>void
}){
 let disposed=false,checking:Promise<boolean>|null=null,disposing:Promise<boolean>|null=null
 const clean=()=>{const state=options.state();return !state.dirty&&!state.blocked}
 async function check(){
  if(disposed)return true
  while(true){
   const pending=options.waitForSave?.()
   if(!pending)break
   await pending
  }
  if(disposed)return true
  const state=options.state()
  if(state.blocked){options.notify();return false}
  if(!state.dirty)return true
  if(!options.confirm())return false
  try{return await options.save()&&clean()}catch{return false}
 }
 return {
  canClose(){if(disposing)return disposing;if(!checking)checking=check().finally(()=>{checking=null});return checking},
  dispose(){
   if(disposed)return Promise.resolve(true)
   if(disposing)return disposing
   if(checking||!clean())return Promise.resolve(false)
   disposing=(async()=>{
    options.setClosing?.(true)
    try{
     await options.release()
     if(!clean())return false
     options.cleanup();disposed=true;return true
    }catch{return false}
    finally{if(!disposed)options.setClosing?.(false);disposing=null}
   })()
   return disposing
  },
 }
}

/** Installed while booting as fail-closed, then replaced by the mounted editor. */
export function installEditorCloseLifecycle(stage:Window,lifecycle:{canClose:()=>Promise<boolean>;dispose:()=>Promise<boolean>;canSleep?:()=>boolean}){
 const view=stage as unknown as {dyofficeEditorCanClose?:()=>boolean|Promise<boolean>;dyofficeEditorDispose?:()=>Promise<boolean>;dyofficeEditorCanSleep?:()=>boolean}
 view.dyofficeEditorCanClose=lifecycle.canClose
 view.dyofficeEditorDispose=lifecycle.dispose
 view.dyofficeEditorCanSleep=()=>!assistantHasPendingWork()&&(lifecycle.canSleep?.()??true)
}
