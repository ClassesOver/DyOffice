import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {Readable} from 'node:stream'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {createGlobalConfigService} from '../../server/src/modules/admin/service.ts'
import {syncFileAssistantChat} from '../../server/src/modules/files/assistant-chat.ts'
import {createXlsxNativeWorker} from '../../worker/src/native/xlsx.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'
import {createCrossPlatformProcess} from '../../worker/src/sandbox/cross-platform-process.ts'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {password} from '../helpers/identity.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {docxBytes,fileFixture,importFile} from '../helpers/files.mjs'
import {officeBrowserAsset as dist} from '../helpers/office-browser-assets.mjs'
import {mockProviderNetwork} from '../helpers/provider-network.mjs'
import {sheetsGateway} from '../helpers/sheets-gateway.mjs'

function selectGridRange(page,address){
 return page.evaluate(address=>{
  const api=window.__genofficeDebug.univerAPI,workbook=api.getActiveWorkbook(),worksheet=workbook.getActiveSheet()
  const range=worksheet.getRange(address)
  workbook.setActiveRange(range)
  // Facade selection does not reliably emit the event dispatched by a grid gesture.
  api.fireEvent(api.Event.SelectionChanged,{workbook,worksheet,selections:[range.getRange()]})
 },address)
}

async function verifyQueuedDraft(page,panel,composer,format){
 const requests=[]
 const skill={name:'office-queue',description:'Word, Excel and PowerPoint review',body:'QUEUE-SKILL-INSTRUCTION'}
 const nextSkill={...skill,name:'next-draft-skill',body:'NEXT-DRAFT-INSTRUCTION'}
 const list=route=>route.fulfill({json:[skill,nextSkill]})
 const detail=route=>route.fulfill({json:route.request().url().endsWith(nextSkill.name)?nextSkill:skill})
 await page.route('**/api/v1/skills',list)
 await page.route('**/api/v1/skills/*',detail)
 let release
 const hold=new Promise(resolve=>{release=resolve})
 const simulate=async route=>{
  requests.push(route.request().postDataJSON().request.messages.findLast(m=>m.role==='user').text)
  if(requests.length===1)await hold
  const response=format==='xlsx'&&requests.length===2
   ?'event: error\ndata: {"message":"Temporary queue failure"}'
   :'event: delta\ndata: {"text":"Queue reply"}'
  await route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 }
 await page.route('**/api/v1/ai/turns',simulate)
 async function attachSkill(name){
  await panel.locator('.ai-plus-btn').click()
  await page.getByRole('menuitem',{name:'技能'}).click()
  const choice=page.getByRole('menuitemcheckbox',{name:new RegExp(name)})
  await choice.click()
  await choice.press('Escape')
 }
 try{
  await composer.fill('First running question')
  await composer.press('Enter')
  await expect.poll(()=>requests.length).toBe(1)
  if(format==='xlsx')await selectGridRange(page,'A2:B3')
  await panel.locator('.ai-plus-btn').click()
  const picker=page.waitForEvent('filechooser')
  await page.getByRole('menuitem',{name:'添加文件'}).click()
  await (await picker).setFiles({name:'queue.txt',mimeType:'text/plain',buffer:Buffer.from('Queue attachment')})
  await expect(panel.locator('.ai-attachments')).toContainText('queue.txt')
  await attachSkill(skill.name)
  await composer.fill('Queued question')
  await composer.press('Enter')
  await expect(composer).toHaveValue('')
  await expect(panel.locator('.ai-skill-chips:not(.ai-skill-chips-sent)')).toHaveCount(0)
  if(format==='xlsx')await selectGridRange(page,'A1:B2')
  await attachSkill(nextSkill.name)
  await composer.fill('Unsent next question')
  release()
  await expect.poll(()=>requests.length).toBe(2)
  assert.match(requests[1],/QUEUE-SKILL-INSTRUCTION/)
  assert.doesNotMatch(requests[1],/NEXT-DRAFT-INSTRUCTION/)
  await expect(panel.locator('.ai-skill-chips:not(.ai-skill-chips-sent)')).toHaveText(nextSkill.name)
  await expect(panel.locator('.ai-msg-user').filter({hasText:'Queued question'})).toContainText('queue.txt')
  if(format==='xlsx'){
   assert.match(requests[1],/User selection: A2:B3/)
   await expect(panel.locator('.ai-msg-user').filter({hasText:'Queued question'}).locator('.ai-msg-scope')).toContainText('A2:B3')
  }
  await expect(composer).toHaveValue('Unsent next question')
  if(format==='xlsx')await panel.locator('.ai-retry-btn').click()
  else await panel.getByRole('button',{name:'重新生成',exact:true}).click()
  await expect.poll(()=>requests.length).toBe(3)
  assert.match(requests[2],/Queued question/)
  assert.match(requests[2],/QUEUE-SKILL-INSTRUCTION/)
  assert.doesNotMatch(requests[2],/NEXT-DRAFT-INSTRUCTION|Unsent next question/)
  if(format==='xlsx'){
   assert.match(requests[2],/User selection: A2:B3/)
   const retried=panel.locator('.ai-msg-user').filter({hasText:'Queued question'})
   await expect(retried).toHaveCount(1)
   await expect(retried.locator('.ai-skill-chip-name')).toHaveText(skill.name)
  }
  await expect(panel.locator('.ai-msg-user').last()).toContainText('queue.txt')
  await expect(composer).toHaveValue('Unsent next question')
  await expect(panel.locator('.ai-skill-chips:not(.ai-skill-chips-sent)')).toHaveText(nextSkill.name)
 }finally{
  release()
  await page.unroute('**/api/v1/ai/turns',simulate)
  await page.unroute('**/api/v1/skills',list)
  await page.unroute('**/api/v1/skills/*',detail)
 }
}

test('Word, Sheets and Slides can start a fresh chat after restoring file history',{timeout:120000},async t=>{
 const origin='http://127.0.0.1:43691',f=await fileFixture(t,{origin,buildApp:false})
 const keyring={activeKeyId:'fixture',keys:{fixture:new Uint8Array(32).fill(42)}}
 await createGlobalConfigService({transactions:f.transactions,keyring}).saveGlobalConfig(f.adminSigned.token,0,{upserts:[
  {id:'fixture',kind:'chat',providerId:'openai',label:'Test model',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',enabled:true,apiKey:'fixture-key'},
 ],defaults:{chat:'fixture'}})
 await f.preferences.update(f.alice.token,{language:'zh',showAssistant:true,autoSave:false})
 let sheetsRuntime
 if(process.env.DYOFFICE_XLSX_NODE_ENGINE){
  sheetsRuntime=await configuredSheetsRuntime({
   DYOFFICE_AUTH_MODE:'local',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,DYOFFICE_NATIVE_XLSX_DIRECTORY:dist('sheets'),
   DYOFFICE_XLSX_NODE_ENGINE:process.env.DYOFFICE_XLSX_NODE_ENGINE,DYOFFICE_XLSX_GATEWAY_RUNNER:process.env.DYOFFICE_XLSX_GATEWAY_RUNNER,
  },{enabled:true})
  f.cleanup.unshift(()=>sheetsRuntime.close())
 }else{
  const gateway=await sheetsGateway(t)
  const manifest=JSON.parse(await readFile(process.env.DYOFFICE_TEST_HOST_MANIFEST??new URL('../../../../.dyoffice-native-build/host-manifest.json',import.meta.url),'utf8'))
  const sheetsNative=createXlsxNativeWorker(createCrossPlatformProcess({deploymentId:f.deploymentId,binary:manifest.nativeBinary,sha256:manifest.nativeSha256,
   allowedCommands:['open','read_range','read_formula_cells','read_row_outline','read_media','recalc_cells','save_archive','close']}))
  sheetsRuntime={sheetsNative,sheetsPlanner:gateway.planWorkbookSave,sheetsPackageReader:gateway.readWorkbookPackage}
 }
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  globalConfigKeyring:keyring,providerGateway:{mode:'shared'},codingHarnesses:false,rateLimit:{max:5000,windowMs:60000},
  nativeDocsDirectory:dist('docs'),nativeSheetsDirectory:dist('sheets'),nativeSlidesDirectory:dist('slides'),localShellDirectory:dist('local-shell'),
  slidesHost:{openSession(input){return openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})}},
  ...sheetsRuntime})
 f.cleanup.unshift(()=>app.close())
 await app.listen({host:'127.0.0.1',port:43691})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const report='## FRESH-REPLY\n\n| 指标 | 同比 |\n|---|---|\n| 收入 | **+13.5%** |\n\n1. **[查看明细](sheetnav://B12)**'
 const observed=[]
 const provider=mockProviderNetwork(t,()=>{
  observed.push(JSON.parse(provider.wire.toString()).messages)
  return Readable.from([Buffer.from('data: '+JSON.stringify({choices:[{delta:{content:report},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')])
 })
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 const peer=await browser.newPage({viewport:{width:1280,height:900}})
 const peerRequests=[]
 peer.on('request',request=>{
  if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/v1/ai/turns'){
   const turn=request.postDataJSON()?.request
   if(turn?.format)peerRequests.push(turn)
  }
 })
 await page.addInitScript(()=>{globalThis.window.__genofficeDebugHooks=true})
 for(const tab of [page,peer]){
  await stubHomeHero(tab)
  await tab.goto(origin)
  await tab.getByLabel('用户名',{exact:true}).fill('alice')
  await tab.getByLabel('密码',{exact:true}).fill(password)
  await tab.getByRole('button',{name:'登录',exact:true}).click()
  await expect(tab.locator('.home')).toBeVisible()
 }
 for(const [format,bytes] of [['docx',await docxBytes()],['xlsx',await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url))],['pptx',await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url))]]){
  await t.test(format,async()=>{
   const {file}=await importFile(f,f.alice.token,bytes,'new-chat.'+format)
   await page.goto(origin+'/native-'+format+'/?fileId='+file.fileId)
   await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
   const rail=page.locator(format==='xlsx'?'.expand-copilot':'.ai-rail').first()
   if(await rail.isVisible())await rail.click()
   const panel=page.locator(format==='xlsx'?'.copilot:not(.collapsed)':'.ai-panel')
   const composer=panel.locator('textarea'),reset=panel.getByRole('button',{name:'新对话',exact:true})
   await expect(composer).toBeVisible();await expect(reset).toHaveCount(0)
   const turnId=randomUUID()
   const history=updates=>syncFileAssistantChat(f.transactions,f.alice.token,file.fileId,{updates})
   await history([{turnId,role:'user',state:'done',seq:0,text:'OLD-QUESTION'},{turnId,role:'assistant',state:'done',seq:1,text:'OLD-REPLY'}])
   await expect(panel.getByText('OLD-REPLY',{exact:true})).toBeVisible()
   await peer.goto(page.url())
   await expect(peer.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
   const peerRail=peer.locator(format==='xlsx'?'.expand-copilot':'.ai-rail').first()
   if(await peerRail.isVisible())await peerRail.click()
   const peerPanel=peer.locator(format==='xlsx'?'.copilot:not(.collapsed)':'.ai-panel, [aria-label="Office 助手对话"]')
   await expect(peerPanel.getByText('OLD-REPLY',{exact:true})).toBeVisible()
   await peerPanel.locator('textarea').fill('OLD-PEER-'+format)
   await peerPanel.getByRole('button',{name:'发送',exact:true}).click()
   await expect(panel.getByText('FRESH-REPLY',{exact:true})).toBeVisible()
   await composer.fill('FRESH-QUESTION-'+format)
   await reset.click({timeout:5000})
   await expect(reset).toHaveCount(0)
   await expect(panel.getByText('OLD-REPLY',{exact:true})).toHaveCount(0)
   await expect(composer).toHaveValue('FRESH-QUESTION-'+format)
   if(format==='docx'){
    await page.locator('.tiptap.doc-page').first().evaluate(node=>node.editor.commands.setTextSelection({from:1,to:5}))
   }else if(format==='xlsx'){
    await selectGridRange(page,'A2:B3')
    await expect(panel.locator('.ai-scope-hint')).toContainText('A2:B3')
   }else{
    const {box,width}=await page.evaluate(async()=>{
     const slide=(await window.slidesApi.getRenderSlides())[0]
     return {box:slide.nodes.find(n=>n.presetGeometry==='roundRect').box,width:slide.widthPx}
    })
    const surface=page.locator('.stage-rel'),stage=await surface.boundingBox(),scale=stage.width/width
    await surface.click({position:{x:(box.x+box.w/2)*scale,y:(box.y+box.h/2)*scale}})
   }
   const count=observed.length
   await panel.getByRole('button',{name:'发送',exact:true}).click()
   await expect(panel.getByText('FRESH-REPLY',{exact:true})).toBeVisible({timeout:15000})
   assert.equal(observed.length,count+1)
   assert.match(JSON.stringify(observed.at(-1)),new RegExp('FRESH-QUESTION-'+format))
   assert.doesNotMatch(JSON.stringify(observed.at(-1)),/OLD-QUESTION|OLD-REPLY/)
   await expect(reset).toBeVisible()
   await expect.poll(async()=>(await syncFileAssistantChat(f.transactions,f.alice.token,file.fileId,{thread:null})).messages.map(m=>m.text)).toEqual(['FRESH-QUESTION-'+format,report])
   assert.deepEqual((await history([])).messages.map(m=>m.text),['OLD-QUESTION','OLD-REPLY','OLD-PEER-'+format,report])
   await expect(peerPanel.locator('.ai-msg-user')).toHaveText([new RegExp('FRESH-QUESTION-'+format+'$')])
   await peerPanel.locator('textarea').fill('PEER-FOLLOWUP-'+format)
   await peerPanel.getByRole('button',{name:'发送',exact:true}).click()
   await expect(panel.locator('.ai-msg-assistant')).toHaveCount(2)
   await expect.poll(async()=>(await syncFileAssistantChat(f.transactions,f.alice.token,file.fileId,{thread:null})).messages.at(-1)?.state).toBe('done')
   for(const target of [peerPanel,panel])await expect(target.locator('.ai-msg-user')).toHaveText([new RegExp('FRESH-QUESTION-'+format+'$'),new RegExp('PEER-FOLLOWUP-'+format+'$')])
   assert.match(JSON.stringify(observed.at(-1)),new RegExp('FRESH-QUESTION-'+format))
   assert.doesNotMatch(JSON.stringify(observed.at(-1)),/OLD-QUESTION|OLD-REPLY|OLD-PEER/)
   if(format!=='docx'){
    const readOnlyTurns=peerRequests.filter(turn=>turn.format===format)
    assert.equal(readOnlyTurns.length,2)
    assert.ok(readOnlyTurns.every(turn=>turn.tools.length===0))
   }
   const sent=panel.locator('.ai-msg-user').filter({hasText:'FRESH-QUESTION-'+format}).locator('.ai-msg-scope')
   await expect(sent).toBeVisible()
   const quoted=await sent.innerText()
   const stored=(await syncFileAssistantChat(f.transactions,f.alice.token,file.fileId,{thread:null})).messages.find(m=>m.text==='FRESH-QUESTION-'+format).scope
   assert.ok(stored?.label)
   if(format==='docx')assert.ok(stored.text)
   else assert.equal(stored.text,undefined)
   await page.reload()
   await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
   if(await rail.isVisible())await rail.click()
   await expect.poll(()=>sent.innerText()).toBe(quoted)
   const restored=panel.locator('.ai-msg-assistant').filter({hasText:'FRESH-REPLY'}).first()
   await expect(restored.locator('.ai-md-h2')).toHaveText('FRESH-REPLY')
   await expect(restored.locator('table td strong')).toHaveText('+13.5%')
   await expect(restored.locator('ol li')).toHaveCount(1)
   assert.equal(observed.length,count+2,'restoring a reply does not call the model again')
   if(format==='xlsx'){
    await restored.getByRole('link',{name:'查看明细'}).click()
    await expect.poll(()=>page.evaluate(()=>{const range=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveRange();return [range.getRow(),range.getColumn()]})).toEqual([11,1])
    for(const original of ['A2:B3',null]){
     await selectGridRange(page,original??'A1')
     const hint=panel.locator('.ai-scope-hint')
     if(original)await expect(hint).toContainText(original)
     else await expect(hint).toHaveCount(0)
     const requests=[]
     const simulate=route=>{
      requests.push(route.request().postDataJSON().request.messages.findLast(m=>m.role==='user').text)
      const body=requests.length===1?'event: error\ndata: {"message":"Temporary failure"}':'event: delta\ndata: {"text":"Recovered"}'
      return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
     }
     await page.route('**/api/v1/ai/turns',simulate)
     try{
      await composer.fill('Retry '+(original??'unscoped'))
      await panel.getByRole('button',{name:'发送',exact:true}).click()
      const retry=panel.locator('.ai-retry-btn')
      await expect(retry).toBeVisible()
      await selectGridRange(page,'A1:B2')
      await expect(hint).toContainText('A1:B2')
      await retry.click()
      await expect.poll(()=>requests.length).toBe(2)
      for(const request of requests){
       if(original)assert.match(request,/User selection: A2:B3/)
       else assert.doesNotMatch(request,/User selection:/)
       assert.doesNotMatch(request,/User selection: A1:B2/)
      }
      await expect(retry).toHaveCount(0)
     }finally{await page.unroute('**/api/v1/ai/turns',simulate)}
    }
   }
   await verifyQueuedDraft(page,panel,composer,format)
   assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  })
 }
})
