// Record only the Office operations and their outcomes. Prompts and file IDs stay local.
export async function traceSlidesAssistantSend(t,page,prompt,send){
 const events=[]
 const record=(request,outcome)=>{
  if(request.method()!=='POST'||events.length>=32)return
  const path=new URL(request.url()).pathname
  const operation=path==='/api/v1/ai/turns'?'turn'
   :path.match(/\/slides\/(history-batch-begin|history-batch-end|apply)$/)?.[1]
  if(operation)events.push([operation,outcome])
 }
 const started=request=>record(request,'started')
 const received=response=>record(response.request(),response.status())
 const failed=request=>record(request,'failed')
 page.on('request',started).on('response',received).on('requestfailed',failed)
 try{
  return await send()
 }catch(error){
  const panel=await page.evaluate(prompt=>{
   const root=document.querySelector('.ai-panel')
   return {
    composerRetainedPrompt:root?.querySelector('textarea')?.value===prompt,
    hasError:!!root?.querySelector('.ai-msg-error'),
    busy:!!root?.querySelector('.ai-stop-btn'),
   }
  },prompt).catch(()=>null)
  t.diagnostic('PPTX assistant send '+JSON.stringify({events,panel}))
  throw error
 }finally{
  page.off('request',started).off('response',received).off('requestfailed',failed)
 }
}
