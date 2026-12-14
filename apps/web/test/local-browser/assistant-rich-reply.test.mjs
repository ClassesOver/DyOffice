import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {PDFDocument} from 'pdf-lib'
import {expect} from '@playwright/test'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {mockProviderNetwork} from '../helpers/provider-network.mjs'
import {buildLocalApp} from '../../server/src/app.ts'
import {createGlobalConfigService} from '../../server/src/modules/admin/service.ts'

const nativePdfDirectory=process.env.DYOFFICE_TEST_NATIVE_PDF_DIST

test('native PDF assistant confines wide content and follows streamed replies until the reader scrolls away',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 let app,browser
 t.after(async()=>{await browser?.close();app?.server.closeAllConnections();await app?.close()})
 const origin='http://127.0.0.1:4257',f=await fileFixture(t,{origin,buildApp:false})
 const keyring={activeKeyId:'rich',keys:{rich:new Uint8Array(32).fill(47)}}
 const revision='saved_revision_'.repeat(12)
 const content='# Review summary\n\nReview complete\n\nUse `reviewer_id` to match this record.\n\n## Checked fields\n\n- Reviewer is present\n- Saved version is recorded\n\n| Field | Value |\n| --- | --- |\n| Reviewer | Alice |\n| Source | '+revision+' |\n\n```json\n'+JSON.stringify({reviewer:'Alice',revision})+'\n```'
 const middle=Promise.withResolvers(),last=Promise.withResolvers(),cancel=Promise.withResolvers()
 t.after(()=>{middle.resolve();last.resolve();cancel.resolve()})
 let turns=0
 const delta=text=>Buffer.from('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\n')
 const finish=reason=>Buffer.from('data: '+JSON.stringify({choices:[{delta:{},finish_reason:reason}],usage:{prompt_tokens:20,completion_tokens:10,prompt_tokens_details:{cached_tokens:5}}})+'\n\ndata: [DONE]\n\n')
 const readPage=Buffer.from('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:'read',type:'function',function:{name:'read_pages',arguments:'{"start":1}'}}]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n')
 mockProviderNetwork(t,()=>++turns===1?Readable.from([delta('Checking the first page'),readPage]):turns===2?Readable.from([delta(content),finish('stop')]):Readable.from((async function*(){
  if(turns===5){yield delta('   ');yield finish('stop');return}
  if(turns===4){
   yield delta('Partial before stopping')
   await cancel.promise
   yield finish('stop')
   return
  }
  yield delta(Array.from({length:55},(_,i)=>'Paragraph '+i).join('\n\n'))
  await middle.promise;yield delta('\n\nReading position marker')
  await last.promise;yield delta('\n\nFinal paragraph');yield finish('length')
 })()))
 await createGlobalConfigService({transactions:f.transactions,keyring}).saveGlobalConfig(f.adminSigned.token,0,{upserts:[{id:'chat',kind:'chat',providerId:'deepseek',label:'Test model',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',enabled:true,apiKey:'synthetic-key'}],defaults:{chat:'chat'}})
 const pdf=await PDFDocument.create();pdf.addPage([400,300]).drawText('Rich reply layout')
 const source=(await importFile(f,f.alice.token,Buffer.from(await pdf.save()),'rich.pdf')).file
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,globalConfigKeyring:keyring,providerGateway:{mode:'shared'},codingHarnesses:false,nativePdfDirectory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 await app.listen({host:'127.0.0.1',port:4257});browser=await launchTestBrowser()
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 await stubHomeHero(page)
 await page.goto(origin);await page.getByLabel('用户名',{exact:true}).fill('alice');await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/?entry=rich-reply#/file/'+source.fileId)
 const frame=page.locator('iframe.workspace-document-frame')
 await expect(frame).toHaveAttribute('src','/native-pdf/?fileId='+source.fileId)
 const editor=frame.contentFrame()
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready')
 await editor.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=editor.locator('.shared-editor-assistant')
 const prompt='# 展示核对结果\n\n  保留 **原文** 和 [引用](https://example.org/review)\n  `reviewer_id`'
 await assistant.getByRole('textbox',{name:'消息',exact:true}).fill(prompt)
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 await expect(assistant.getByText('Review complete',{exact:true})).toBeVisible({timeout:30000})
 await expect(assistant.locator('.ai-message-usage')).toHaveText('↑20 ↓10')
 await expect(assistant.locator('.ai-composer .ai-usage-chip')).toHaveText('Σ ↑20 ↓10')
 await expect(assistant.locator('.ai-message-usage .ai-usage-chip')).toHaveAttribute('title',/缓存命中 25%/)
 await expect(assistant.getByText('Checking the first page',{exact:true})).toBeAttached()
 const userMessage=assistant.locator('.ai-msg-user').filter({hasText:'展示核对结果'}).last()
 await expect.poll(()=>userMessage.innerText()).toBe(prompt)
 await expect(userMessage.locator('h1,strong,a,code')).toHaveCount(0)
 await mkdir('test-results/office-dock-unified',{recursive:true})
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:1000})
  for(const theme of ['light','dark']){
   await editor.locator('html').evaluate((root,theme)=>root.dataset.theme=theme,theme)
   await assistant.scrollIntoViewIfNeeded()
   const table=assistant.locator('.ai-md-table-wrap'),code=assistant.locator('.ai-md-pre')
   await expect(table).toBeVisible();await expect(code).toBeVisible()
   await expect(assistant.locator('.ai-md-h1')).toHaveText('Review summary')
   await expect(assistant.locator('.ai-md-h2')).toHaveText('Checked fields')
   await expect(assistant.locator('.ai-md p code')).toHaveText('reviewer_id')
   assert.ok(await assistant.locator('.ai-chat').evaluate(node=>node.scrollWidth<=node.clientWidth+1),'rich replies do not widen the conversation')
   for(const block of [table,code])assert.ok(await block.evaluate(node=>node.scrollWidth>node.clientWidth),'wide content scrolls within its block')
   assert.ok(await table.locator('th').first().evaluate(node=>node.getBoundingClientRect().width>=50),'table headings retain readable column widths')
   await assistant.locator('.ai-chat').evaluate(node=>node.scrollTop=0)
   await assistant.screenshot({path:`test-results/office-dock-unified/pdf-rich-reply-${width}-${theme}.png`,animations:'disabled'})
  }
 }
 await page.setViewportSize({width:1440,height:1000})
 const chat=assistant.locator('.shared-assistant-feed')
 await assistant.getByRole('textbox',{name:'消息',exact:true}).fill('继续核对')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 try{
  await expect(assistant.getByText('Paragraph 54',{exact:true})).toBeAttached()
  const replying=assistant.getByRole('status',{name:'正在回复',exact:true})
  await expect(replying).toBeVisible()
  const bottomGap=()=>chat.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop)
  await expect.poll(bottomGap).toBeLessThan(2)
  await chat.evaluate(node=>new Promise(resolve=>{node.addEventListener('scroll',resolve,{once:true});node.scrollTop=100}))
  await expect.poll(bottomGap).toBeGreaterThan(48)
  middle.resolve()
  await expect(assistant.getByText('Reading position marker',{exact:true})).toBeAttached()
  assert.equal(await chat.evaluate(node=>node.scrollTop),100)
  await chat.evaluate(node=>new Promise(resolve=>{node.addEventListener('scroll',resolve,{once:true});node.scrollTop=node.scrollHeight}))
  await expect.poll(bottomGap).toBeLessThan(2)
  last.resolve()
  await expect(assistant.getByText('Final paragraph',{exact:true})).toBeAttached()
  await expect(replying).toHaveCount(0)
  const partial=assistant.locator('.ai-msg-assistant').filter({hasText:'Final paragraph'})
  await expect(partial.getByRole('alert')).toContainText('长度上限')
  await expect(assistant.locator('.ai-composer .ai-usage-chip')).toHaveText('Σ ↑40 ↓20')
  await expect.poll(bottomGap).toBeLessThan(2)
 }finally{middle.resolve();last.resolve()}
 await assistant.getByRole('textbox',{name:'消息',exact:true}).fill('停止测试')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 const stopped=assistant.locator('.ai-msg-assistant').filter({hasText:'Partial before stopping'})
 try{
  await expect(stopped).toBeVisible()
  await assistant.getByRole('button',{name:'停止',exact:true}).click()
  await expect(stopped.locator('.assistant-reply-status')).toHaveText('已停止')
 }finally{cancel.resolve()}
 await assistant.getByRole('textbox',{name:'消息',exact:true}).fill('空回复测试')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 await expect(assistant.getByText('（无回复）',{exact:true})).toBeVisible()
 await page.reload()
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready')
 if(!await assistant.isVisible())await editor.getByRole('button',{name:'AI 助手',exact:true}).click()
 await expect(stopped.locator('.assistant-reply-status')).toHaveText('已停止')
 await expect(assistant.getByText('（无回复）',{exact:true})).toBeVisible()
 const restored=assistant.locator('.ai-msg-assistant').filter({hasText:'Review complete'})
 await expect(restored.getByText('Checking the first page',{exact:true})).toBeAttached()
 await expect(assistant.locator('.ai-msg-assistant').filter({hasText:'Final paragraph'})).toContainText('长度上限')
 assert.equal((await f.files.openFile(f.alice.token,source.fileId)).file.revision,source.revision)
})
