import test from 'node:test'
import assert from 'node:assert/strict'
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
 const prompts=['First desk question','Phone follow up','Fresh desk question','Fresh phone follow up']
 const calls=[]
 async function device(viewport){
  const page=await browser.newPage({viewport})
  await stubHomeHero(page)
  await page.route('**/api/v1/ai/catalog',r=>r.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
  await page.route('**/api/v1/ai/turns',r=>{
   const {format,messages}=r.request().postDataJSON().request
   if(format!=='pdf')return r.fallback()
   const prompt=prompts.find(p=>messages.at(-1).text.includes(p))
   calls.push(messages.map(m=>m.text))
   return r.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: '+JSON.stringify({text:'Answer for '+prompt})+'\n\nevent: done\ndata: {}\n\n'})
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
 const phoneDraft=phone.panel.getByRole('textbox',{name:'消息'})
 await phoneDraft.fill(prompts[3])
 await pc.panel.getByRole('button',{name:'新对话',exact:true}).click()
 await expect(phone.panel.locator('.ai-msg')).toHaveCount(0)
 await expect(phoneDraft).toHaveValue(prompts[3])
 assert.equal(calls.length,2)
 await pc.ask(prompts[2])
 await expect(phone.panel.getByText('Answer for '+prompts[2],{exact:true})).toBeVisible()
 await phone.panel.getByRole('button',{name:'发送',exact:true}).click()
 await expect(phone.panel.getByText('Answer for '+prompts[3],{exact:true})).toBeVisible()
 assert.ok(calls[3].includes('Answer for '+prompts[2]))
 assert.doesNotMatch(JSON.stringify(calls.slice(2)),/First desk question|Phone follow up/)
 await expect(pc.panel.getByText('Answer for '+prompts[3],{exact:true})).toBeVisible()
 await phone.page.reload()
 await phone.open()
 const expected=prompts.slice(2).flatMap(p=>[p,'Answer for '+p])
 for(const {panel} of [pc,phone])await expect(panel.locator('.ai-msg')).toHaveText(expected)
 assert.equal(calls.length,4)
})
