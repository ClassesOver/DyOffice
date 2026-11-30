import {expect} from '@playwright/test'

/** Send via the real focused button without relying on pointer coordinates in
 * the animated PDF dock. Assert the initial request separately from any tool
 * continuation so a missed submission does not look like a model timeout. */
export async function submitPdfAssistantPrompt(page,assistant,prompt){
 const composer=assistant.getByRole('textbox',{name:'消息',exact:true})
 const send=assistant.getByRole('button',{name:'发送',exact:true})
 await composer.fill(prompt)
 await expect(composer).toHaveValue(prompt)
 await expect(send).toBeEnabled()
 await send.focus()
 await expect(send).toBeFocused()
 await Promise.all([
  page.waitForRequest(req=>{
   if(req.method()!=='POST'||new URL(req.url()).pathname!=='/api/v1/ai/turns')return false
   try{
    const body=req.postDataJSON(),messages=body?.request?.messages
    return body?.request?.format==='pdf'&&Array.isArray(messages)&&messages.at(-1)?.role==='user'&&
      typeof messages.at(-1)?.text==='string'&&messages.at(-1).text.startsWith(prompt)
   }catch{return false}
  },{timeout:10000}),
  send.press('Enter'),
 ])
}
