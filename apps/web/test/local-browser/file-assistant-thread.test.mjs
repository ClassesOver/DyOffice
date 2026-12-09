import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {PDFDocument} from 'pdf-lib'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {password} from '../helpers/identity.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'
const nativePdfDirectory=(process.env.DYOFFICE_TEST_NATIVE_PDF_DIST||process.env.DYOFFICE_TEST_OFFICE_ASSETS)&&officeBrowserAsset('pdf')

test('desktop and mobile continue the same Office thread, including after New chat and reload',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const origin='http://127.0.0.1:43563',f=await fileFixture(t,{origin,buildApp:false})
 const doc=await PDFDocument.create()
 doc.addPage()
 const {file:{fileId}}=await importFile(f,f.alice.token,Buffer.from(await doc.save()),'thread.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,
  csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory,localShellDirectory:officeBrowserAsset('local-shell')})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:43563,host:'127.0.0.1'})
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const prompts=['First desk question','Phone follow up','Fresh desk question','Fresh phone follow up','Continue with the saved answer','Continue with the restored history']
 const overlap=['Desk starts first','Phone starts second','Phone follows both']
 const deskStarted=Promise.withResolvers(),deskMayFinish=Promise.withResolvers()
 const closePrompt='Finish just before reload'
 const finalText='完整回复'.repeat(5998)+'🌐END'
 const calls=[]
 async function device(viewport){
  const page=await browser.newPage({viewport})
  await stubHomeHero(page)
  await page.route('**/api/v1/ai/catalog',r=>r.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
  await page.route('**/api/v1/ai/turns',async r=>{
   const {format,messages}=r.request().postDataJSON().request
   if(format!=='pdf')return r.fallback()
   const prompt=[...prompts,...overlap,closePrompt].find(p=>messages.at(-1).text.includes(p))
   calls.push(messages.map(m=>m.text))
   if(prompt===overlap[0]){deskStarted.resolve();await deskMayFinish.promise}
   return r.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: '+JSON.stringify({text:prompt===closePrompt?finalText:'Answer for '+prompt})+'\n\nevent: done\ndata: {}\n\n'})
  })
  await page.goto(origin)
  await page.getByLabel('用户名',{exact:true}).fill('alice')
  await page.getByLabel('密码',{exact:true}).fill(password)
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await expect(page.locator('.home')).toBeVisible()
  await page.goto(origin+'/native-pdf/?fileId='+fileId)
  const panel=page.locator('.shared-editor-assistant')
  async function open(){
   await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:20000})
   if(!await panel.isVisible())await page.getByRole('button',{name:'AI 助手',exact:true}).click()
   await expect(panel).toBeVisible()
  }
  await open()
  return {page,panel,open,async ask(prompt){
   await panel.getByRole('textbox',{name:'消息'}).fill(prompt)
   await panel.getByRole('button',{name:'发送',exact:true}).click()
   await expect(panel.getByText('Answer for '+prompt,{exact:true})).toBeVisible()
  }}
 }
 const pc=await device({width:1440,height:1000}),phone=await device({width:390,height:844})
 await pc.ask(prompts[0])
 await expect(phone.panel.getByText('Answer for '+prompts[0],{exact:true})).toBeVisible()
 await phone.ask(prompts[1])
 await expect(pc.panel.getByText('Answer for '+prompts[1],{exact:true})).toBeVisible()
 assert.ok(calls[1].includes('Answer for '+prompts[0]))
 await pc.panel.getByRole('button',{name:'新对话',exact:true}).click()
 await expect(phone.panel.locator('.ai-msg')).toHaveCount(0)
 await pc.ask(prompts[2])
 await expect(phone.panel.getByText('Answer for '+prompts[2],{exact:true})).toBeVisible()
 await phone.ask(prompts[3])
 assert.ok(calls[3].includes('Answer for '+prompts[2]))
 assert.doesNotMatch(JSON.stringify(calls.slice(2)),/First desk question|Phone follow up/)
 await expect(pc.panel.getByText('Answer for '+prompts[3],{exact:true})).toBeVisible()
 await phone.page.reload()
 await phone.open()
 const expected=prompts.slice(2,4).flatMap(p=>[p,'Answer for '+p])
 for(const {panel} of [pc,phone])await expect(panel.locator('.ai-msg')).toHaveText(expected)
 assert.equal(calls.length,4)

 // Block the last ordinary write after the local editor has received the full reply.
 const held=Promise.withResolvers(),chatUrl='**/assistant-chat'
 const holdFinal=route=>{
  const {updates}=route.request().postDataJSON()
  if(updates?.some(m=>m.role==='assistant'&&m.state==='done'&&m.text===finalText))held.resolve(route)
  else return route.continue()
 }
 await phone.page.route(chatUrl,holdFinal)
 await phone.panel.getByRole('textbox',{name:'消息'}).fill(closePrompt)
 await phone.panel.getByRole('button',{name:'发送',exact:true}).click()
 const write=await held.promise
 await expect(phone.panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
 await phone.page.unroute(chatUrl,holdFinal)
 try{await phone.page.reload()}finally{await write.abort().catch(()=>{})}
 await phone.open()
 const persisted=async()=>(await f.files.syncAssistantChat(f.alice.token,fileId,{thread:null})).messages.at(-1)
 await expect.poll(async()=>{const row=await persisted();return [row.state,row.text.length]}).toEqual(['done',finalText.length])
 assert.ok((await persisted()).text===finalText)
 for(const {panel} of [pc,phone])await expect(panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
 assert.equal(calls.length,5)
 await pc.ask(prompts[4])
 assert.equal(calls.at(-1).filter(text=>text===finalText).length,1)

 await t.test('a late first reply returns beside its question after a paged restore reconnects',async()=>{
  const url=phone.page.url()
  await phone.page.goto('about:blank')
  const sync=body=>f.files.syncAssistantChat(f.alice.token,fileId,body)
  const active=await sync({thread:null})
  const {thread}=await sync({thread:active.thread,newThread:true})
  const pairs=Array.from({length:18},(_,i)=>{
   const turnId=randomUUID()
   return [{turnId,role:'user',text:'Question '+i,seq:0,state:'done'},
     {turnId,role:'assistant',text:'Reply '+i,seq:1,state:i?'done':'streaming'}]
  })
  const rows=pairs.flat()
  for(let i=0;i<rows.length;i+=8)await sync({thread,updates:rows.slice(i,i+8)})
  await sync({thread,updates:[{...pairs[0][1],state:'done',seq:2}]})
  const dropNextPage=route=>route.request().postDataJSON().after>0?route.abort():route.continue()
  await phone.page.route(chatUrl,dropNextPage)
  await phone.page.goto(url)
  await phone.open()
  await expect(phone.panel.getByText('Reply 1',{exact:true})).toBeVisible()
  await expect(phone.panel.getByText('Reply 0',{exact:true})).toHaveCount(0)
  await phone.page.unroute(chatUrl,dropNextPage)
  const expected=rows.map(row=>row.text)
  await expect(phone.panel.locator('.ai-msg')).toHaveText(expected)
  assert.equal(calls.length,6)
  await phone.ask(prompts[5])
  assert.deepEqual(calls.at(-1).slice(0,-1),expected)
 })

 await t.test('overlapping questions keep server order on both screens and in the next model request',async()=>{
  await pc.panel.getByRole('button',{name:'新对话',exact:true}).click()
  await expect(phone.panel.locator('.ai-msg')).toHaveCount(0)
  const paused=Promise.withResolvers(),release=Promise.withResolvers()
  const pausePoll=async route=>{paused.resolve();await release.promise;await route.continue()}
  await phone.page.route(chatUrl,pausePoll)
  try{
   await paused.promise
   const first=pc.ask(overlap[0])
   await deskStarted.promise
   const second=phone.ask(overlap[1])
   await expect(phone.panel.getByText(overlap[1],{exact:true})).toBeVisible()
   release.resolve()
   await second
   deskMayFinish.resolve()
   await first
  }finally{
   release.resolve();deskMayFinish.resolve()
   await phone.page.unroute(chatUrl,pausePoll)
  }
  const expected=overlap.slice(0,2).flatMap(p=>[p,'Answer for '+p])
  for(const device of [pc,phone]){
   await expect(device.panel.locator('.ai-msg')).toHaveCount(4)
   await expect(device.panel.getByText(expected[1],{exact:true})).toBeVisible()
  }
  await expect.poll(async()=>{
   const {messages}=await f.files.syncAssistantChat(f.alice.token,fileId,{thread:null})
   return messages.filter(m=>m.role==='assistant').map(m=>m.state)
  }).toEqual(['done','done'])
  await phone.ask(overlap[2])
  const history=calls.at(-1).slice(0,-1).map(text=>text.split('\n')[0])
  const visible=async device=>(await device.panel.locator('.ai-msg').allTextContents()).slice(0,4)
  assert.deepEqual({desktop:await visible(pc),phone:await visible(phone),history},
    {desktop:expected,phone:expected,history:expected})
 })

 await t.test('in-app PDF close waits for the assistant reply to persist',async()=>{
  const doneRequest=Promise.withResolvers(),releaseWrite=Promise.withResolvers()
  const holdReply=async route=>{
   const {updates}=route.request().postDataJSON()
   if(updates?.some(m=>m.role==='assistant'&&m.state==='done'&&m.text===finalText)){
    doneRequest.resolve()
    await releaseWrite.promise
   }
   await route.continue()
  }
  await phone.page.route(chatUrl,holdReply)
  try{
   await phone.panel.getByRole('textbox',{name:'消息'}).fill(closePrompt)
   await phone.panel.getByRole('button',{name:'发送',exact:true}).click()
   await doneRequest.promise
   await expect(phone.panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
   await phone.page.evaluate(()=>{
    window.__closeReceipt='pending'
    void window.dyofficeEditorDispose(true).then(result=>{window.__closeReceipt=String(result)})
   })
   assert.equal(await phone.page.evaluate(()=>window.__closeReceipt),'pending')
   assert.notEqual((await persisted()).text,finalText)
   releaseWrite.resolve()
   await expect.poll(()=>phone.page.evaluate(()=>window.__closeReceipt)).toBe('true')
   assert.equal((await persisted()).text,finalText)
  }finally{
   releaseWrite.resolve()
   await phone.page.unroute(chatUrl,holdReply)
  }
 })


 await t.test('browser reload warns when an already visible reply has no saved row',async()=>{
  const held=Promise.withResolvers()
  let firstRejected=false
  const interruptWrite=route=>{
   const {updates}=route.request().postDataJSON()
   if(!firstRejected&&updates?.some(m=>m.role==='user'&&m.text===closePrompt)){
    firstRejected=true
    return route.fulfill({status:503,json:{error:'Synthetic history close race'}})
   }
   if(updates?.some(m=>m.role==='assistant'&&m.state==='done'&&m.text===finalText))held.resolve(route)
   else return route.continue()
  }
  await pc.page.route(chatUrl,interruptWrite)
  let write
  try{
   await pc.panel.getByRole('textbox',{name:'消息'}).fill(closePrompt)
   await pc.panel.getByRole('button',{name:'发送',exact:true}).click()
   write=await held.promise
   const {turnId,seq}=write.request().postDataJSON().updates.find(m=>m.role==='assistant'&&m.state==='done')
   const saved=async()=>(await f.files.syncAssistantChat(f.alice.token,fileId,{thread:null})).messages.find(m=>m.turnId===turnId&&m.role==='assistant')
   assert.equal(await saved(),undefined)
   await expect(pc.panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
   const prompt=Promise.withResolvers()
   const warn=async dialog=>{prompt.resolve(dialog.type());await dialog.dismiss()}
   pc.page.once('dialog',warn)
   try{
    await pc.page.reload().catch(()=>{})
    assert.equal(await Promise.race([prompt.promise,Promise.resolve(null)]),'beforeunload')
   }finally{pc.page.off('dialog',warn)}
   await expect(pc.panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
   assert.equal(await saved(),undefined)
   await pc.page.unroute(chatUrl,interruptWrite)
   await write.continue()
   write=undefined
   await expect.poll(async()=>{const row=await saved();return row&&[row.state,row.seq,row.text]}).toEqual(['done',seq,finalText])
   await pc.page.reload()
   await pc.open()
   await expect(pc.panel.locator('.ai-msg-assistant').last()).toContainText('🌐END')
  }finally{
   await pc.page.unroute(chatUrl,interruptWrite)
   await write?.abort().catch(()=>{})
  }
 })

})
