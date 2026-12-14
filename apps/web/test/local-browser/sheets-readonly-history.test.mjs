import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {buildSheetsGateway} from '../../server/sheets/build.mjs'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {runFileTransaction} from '../../server/src/modules/files/queries.ts'
import {createLeaseService} from '../../server/src/modules/leases/service.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {password} from '../helpers/identity.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'

for(const nextDraft of ['', 'An independent draft already typed'])test(
 'read-only workbook retains a late rejected question '+(nextDraft?'without overwriting a newer draft':'in the empty composer'),
 {timeout:90000},async t=>{
 const port=43587,origin='http://127.0.0.1:'+port,f=await fileFixture(t,{origin,buildApp:false}),token=f.alice.token
 await f.preferences.update(token,{language:'zh',showAssistant:true,autoSave:false})
 const workbook=await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url))
 const {file:{fileId,revision}}=await importFile(f,token,workbook,'full-readonly.xlsx')
 const dir=await mkdtemp(join(tmpdir(),'dyoffice-history-sheet-'))
 f.cleanup.push(()=>rm(dir,{recursive:true,force:true}))
 await buildSheetsGateway(join(dir,'gateway.mjs'))
 const runtime=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(dir,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(dir,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets')},{enabled:true})
 f.cleanup.unshift(()=>runtime.close())
 await runFileTransaction(f.transactions,token,'files:write',c=>c.query(`INSERT INTO file_assistant_messages(deployment_id,owner_id,file_id,turn_id,role,body,state,seq,position,changed,attachments,thread)
 SELECT f.deployment_id,f.owner_id,f.id,gen_random_uuid(),'user','synthetic','done',0,i,i,'[]'::jsonb,0
 FROM files f CROSS JOIN generate_series(1,2047) AS g(i) WHERE f.id=$1`,[fileId]))
 assert.equal((await f.files.syncAssistantChat(token,fileId,{thread:0,newThread:true})).thread,1)
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,
  objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...runtime})
 f.cleanup.unshift(()=>app.close());await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser(),page=await browser.newPage()
 f.cleanup.unshift(()=>browser.close())
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',r=>r.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 const question='Keep this unsaved question when the reply finishes first'
 let modelRequests=0
 await page.route('**/api/v1/ai/turns',r=>{if((r.request().postData()??'').includes(question))modelRequests++;return r.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: {"text":"Synthetic response"}\n\nevent: done\ndata: {}\n\n'})})
 let writes=0
 const gate=Promise.withResolvers()
 t.after(()=>gate.resolve())
 await page.route('**/assistant-chat',async r=>{
  if(!r.request().postDataJSON().updates?.length)return r.continue()
  if(++writes===1)return r.fulfill({status:503,json:{code:'TEMPORARY_FAILURE'}})
  await gate.promise
  return r.continue()
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const editorId=randomUUID(),leases=createLeaseService({transactions:f.transactions})
 await leases.acquireLease(token,fileId,{editorId})
 await page.goto(origin+'/native-xlsx/?fileId='+fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const composer=page.getByPlaceholder('继续此对话…')
 if(!await composer.isVisible())await page.getByRole("button",{name:"打开 AI 助手",exact:true}).click()
 await expect(composer).toBeVisible()
 await composer.fill(question)
 const rejected=page.waitForResponse(res=>res.url().endsWith('/assistant-chat')&&res.status()===413)
 await page.getByRole('button',{name:'发送',exact:true}).click()
 await expect.poll(()=>modelRequests).toBe(1)
 await expect(page.getByRole('button',{name:'发送',exact:true})).toBeVisible()
 await expect(composer).toHaveValue('')
 if(nextDraft)await composer.fill(nextDraft)
 gate.resolve()
 assert.equal((await (await rejected).json()).code,'FILE_ASSISTANT_HISTORY_FULL')
 await expect(page.getByText('此文件的助手历史已满',{exact:false})).toBeVisible()
 if(nextDraft){
  await expect(page.getByText(question,{exact:true})).toBeVisible()
  await expect(composer).toHaveValue(nextDraft)
 }else await expect(composer).toHaveValue(question,{timeout:3000})
 assert.deepEqual((await f.files.syncAssistantChat(token,fileId,{thread:1})).messages,[])
 assert.equal((await f.files.openFile(token,fileId)).file.revision,revision)
 await expect(page.getByRole('button',{name:'接管编辑',exact:true})).toBeVisible()
})
