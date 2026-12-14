import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {PDFDocument} from 'pdf-lib'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {runFileTransaction} from '../../server/src/modules/files/queries.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {password} from '../helpers/identity.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'

const nativePdfDirectory=(process.env.DYOFFICE_TEST_NATIVE_PDF_DIST||process.env.DYOFFICE_TEST_OFFICE_ASSETS)&&officeBrowserAsset('pdf')
test('the assistant visibly distinguishes a full transcript from a network error',{skip:!nativePdfDirectory,timeout:60000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 const listening=once(server,'listening')
 server.listen(0,'127.0.0.1')
 await listening
 t.after(async()=>{
  server.closeAllConnections()
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
 })
 const origin='http://127.0.0.1:'+server.address().port,f=await fileFixture(t,{origin,buildApp:false}),token=f.alice.token
 const doc=await PDFDocument.create();doc.addPage()
 const {file:{fileId}}=await importFile(f,token,Buffer.from(await doc.save()),'full-transcript.pdf')
 await runFileTransaction(f.transactions,token,'files:write',c=>c.query(`INSERT INTO file_assistant_messages(deployment_id,owner_id,file_id,turn_id,role,body,state,seq,position,changed,attachments,thread)
 SELECT f.deployment_id,f.owner_id,f.id,gen_random_uuid(),'user','synthetic','done',0,i,i,'[]'::jsonb,0
 FROM files f CROSS JOIN generate_series(1,2047) AS g(i) WHERE f.id=$1`,[fileId]))
 assert.equal((await f.files.syncAssistantChat(token,fileId,{thread:0,newThread:true})).thread,1)
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,
  objectStore:f.objects,nativePdfDirectory,localShellDirectory:officeBrowserAsset('local-shell')})
 f.cleanup.unshift(()=>app.close())
 await app.ready()
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',r=>r.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 const modelRequests=[]
 await page.route('**/api/v1/ai/turns',async r=>{modelRequests.push(r.request().postData()??'');return r.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: {"text":"Synthetic ordinary response"}\n\nevent: done\ndata: {}\n\n'})})
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:20000})
 const panel=page.locator('.shared-editor-assistant')
 if(!await panel.isVisible())await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 await expect(panel).toBeVisible()
 const rejected=page.waitForResponse(res=>res.url().endsWith('/assistant-chat')&&res.status()===413)
 await panel.getByRole('textbox',{name:'消息'}).fill('A new question while history is full')
 await panel.getByRole('button',{name:'发送',exact:true}).click()
 assert.equal((await (await rejected).json()).code,'FILE_ASSISTANT_HISTORY_FULL')
 await expect(panel.getByText('此文件的助手历史已满', {exact:false})).toBeVisible({timeout:4500})
 await expect(panel.getByText('Synthetic ordinary response',{exact:true})).toBeVisible()
 await panel.getByRole('button',{name:'新对话',exact:true}).click()
 await expect(panel.getByText('Synthetic ordinary response',{exact:true})).toBeVisible()
 await panel.getByRole('textbox',{name:'消息'}).fill('Keep this second draft')
 await panel.getByRole('button',{name:'发送',exact:true}).click()
 await expect(panel.getByRole('textbox',{name:'消息'})).toHaveValue('Keep this second draft')
 assert.ok(modelRequests.some(payload=>payload.includes('A new question while history is full')))
 assert.ok(modelRequests.every(payload=>!payload.includes('Keep this second draft')))
})
