import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {deflateSync} from 'node:zlib'
import JSZip from 'jszip'
import {PDFArray,PDFDict,PDFDocument,PDFHexString,PDFName,PDFRawStream,PDFString,concatTransformationMatrix,degrees,drawObject,popGraphicsState,pushGraphicsState,rgb} from 'pdf-lib'
import {expect} from '@playwright/test'
import {submitPdfAssistantPrompt} from '../helpers/pdf-assistant-submit.mjs'
import {docxBytes,fileFixture,importFile} from '../helpers/files.mjs'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import {launchTestBrowser,recordVerifiedOfficeEffect} from '../helpers/browser.mjs'
import {password} from '../helpers/identity.mjs'
import {accountAction,settingsTab} from '../helpers/workspace-ui.mjs'
import {isHomeHeroRequest,stubHomeHero} from '../helpers/home-hero.mjs'
import {buildLocalApp} from '../../server/src/app.ts'
import {createAssistantChannelService} from '../../server/src/modules/assistant-channel/service.ts'
import {fileURLToPath} from 'node:url'
import {mkdtemp,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {createGlobalConfigService} from '../../server/src/modules/admin/service.ts'
import {mockProviderNetwork} from '../helpers/provider-network.mjs'
import {readPdfLeafObjects} from '../../../pdf/src/main/text-edit.ts'
import {encryptDocument} from '../../../pdf/src/main/pdf-crypt.ts'
import {readImageSource} from '../../../pdf/src/main/image-edit.ts'
import {pdfInsertFormState} from '../../server/src/pdf/insert-form-integrity.mjs'
import {PNG} from 'pngjs'
import {renderPdfPages} from '../../server/src/pdf/raster.mjs'

const directory=process.env.DYOFFICE_TEST_NATIVE_PDF_DIST
const liveImageConfig=process.env.DYOFFICE_LIVE_PDF_IMAGE_CONFIG

async function expectPdfMockReply(t,assistant,label,mockTurns){
 try {
  await expect(assistant.getByText(label,{exact:true})).toBeVisible({timeout:15000})
 } catch(error) {
  const state=await assistant.evaluate(panel=>({
   userMessages:panel.querySelectorAll('.ai-msg-user').length,
   toolGroups:panel.querySelectorAll('.ai-work-group').length,
   runningTools:panel.querySelectorAll('.ai-work-group.running').length,
   hasAlert:!!panel.querySelector('[role="alert"]'),
   thinking:!!panel.querySelector('.ai-msg-assistant [role="status"]'),
  })).catch(()=>null)
  t.diagnostic('PDF mock continuation: '+JSON.stringify({expected:label,turns:mockTurns(),state}))
  throw error
 }
}
test('workspace PDF replies retain their authors across a settings rename and save', {skip:!directory,timeout:90000},async t=>{
 const port=4467,origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',authorName:'First Reviewer',autoSave:false,showAssistant:false})
 const doc=await PDFDocument.create(),sheet=doc.addPage([400,500])
 sheet.node.addAnnot(doc.context.register(doc.context.obj({Type:'Annot',Subtype:'Text',Rect:[80,300,100,320],P:sheet.ref,Contents:PDFString.of('Original'),T:PDFString.of('Source Author'),F:4})))
 const {file}=await importFile(f,f.alice.token,Buffer.from(await doc.save()),'review.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:960}})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 const editor=page.frameLocator('iframe[data-document-id="'+file.fileId+'"]'),html=editor.locator('html')
 await expect(html).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await html.evaluate(()=>window.pdfApi.getUsername()),'First Reviewer')
 await editor.locator('.pdf-note-pin').click()
 const reply=async text=>{
  await editor.locator('.pdf-note-reply-box textarea').fill(text)
  await editor.locator('.pdf-note-reply-send').click()
  await expect(editor.locator('.pdf-note-comment-body').filter({hasText:text})).toBeVisible()
 }
 const rename=async name=>{
  await page.getByRole('tab',{name:'首页',exact:true}).click()
  await accountAction(page,'个人设置')
  const settings=page.getByRole('dialog',{name:'个人设置'})
  await settingsTab(settings,'通用偏好')
  await settings.getByLabel('文档作者',{exact:true}).fill(name)
  await settings.getByRole('button',{name:'保存个人偏好'}).click()
  await expect(settings).toContainText('个人偏好已保存')
  await settings.getByRole('button',{name:'关闭个人设置'}).click()
  await page.getByRole('tab',{name:'review.pdf',exact:true}).click()
 }
 await reply('First reply')
 await rename('Second  Reviewer')
 await reply('Second reply')
 await rename('')
 const fallback=await html.evaluate(()=>window.pdfApi.getUsername())
 assert.equal(fallback,'alice')
 await reply('Account reply')
 await editor.getByRole('button',{name:'Save',exact:true}).click()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:25000}).not.toBe(file.revision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 const authors=Object.fromEntries(saved.getPage(0).node.Annots().asArray().map(ref=>{
  const dict=saved.context.lookup(ref)
  return [dict.lookup(PDFName.of('Contents')).decodeText(),dict.lookup(PDFName.of('T')).decodeText()]
 }))
 assert.deepEqual(authors,{'Original':'Source Author','First reply':'First Reviewer','Second reply':'Second Reviewer','Account reply':fallback})
})

test('workspace PDF zoom follows personal settings and keeps the last zoom within the account',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((request,response)=>app.routing(request,response))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 for(const account of [f.alice,f.bob])await f.preferences.update(account.token,{language:'en',restoreSession:false,showAssistant:false})
 const doc=await PDFDocument.create()
 doc.addPage([400,1200]).drawText('PDF zoom fixture',{x:50,y:1100})
 doc.addPage([400,1200])
 const bytes=Buffer.from(await doc.save())
 const files=[]
 for(const [index,account] of [f.alice,f.alice,f.alice,f.bob].entries()){
  files.push((await importFile(f,account.token,bytes,`zoom-${index}.pdf`)).file)
 }
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:900}})
 await stubHomeHero(page)
 async function login(username){
  const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
  assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username,password}})).status(),200)
 }
 async function setDefault(mode){
  await page.goto(origin)
  await expect(page.locator('.home')).toBeVisible()
  await accountAction(page,'个人设置')
  const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
  await settingsTab(settings,'通用偏好')
  await settings.getByLabel('PDF 默认缩放',{exact:true}).selectOption(mode)
  await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
  await expect(settings).toContainText('个人偏好已保存')
 }
 const zoom=()=>page.locator('.status-bar .zoom-value').textContent().then(value=>Number.parseInt(value,10))
 async function open(index){
  await page.goto(origin+'/native-pdf/?fileId='+files[index].fileId)
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
  await expect(page.locator('.pdf-page').first().locator('canvas')).toBeVisible()
 }
 await login('alice')
 await setDefault('page')
 await open(0)
 await expect.poll(zoom).toBeLessThan(80)
 const pageZoom=await zoom()
 await page.locator('.status-bar').getByRole('button',{name:'Zoom in',exact:true}).click()
 await expect.poll(zoom).toBeGreaterThan(pageZoom)
 const custom=await zoom()
 const scroll=page.locator('.pdf-scroll')
 await scroll.evaluate(el=>{el.scrollTop=420})
 await expect.poll(()=>page.evaluate(id=>{
  const key=Object.keys(localStorage).find(key=>key.startsWith('genoffice-pdf-view-state:'))
  return key?JSON.parse(localStorage.getItem(key))[id]?.frac:0
 },files[0].fileId)).toBeGreaterThan(0.1)
 await setDefault('last')
 await open(1)
 await expect.poll(zoom).toBe(custom)
 await setDefault('width')
 await open(2)
 await expect.poll(zoom).toBeGreaterThan(100)
 const widthZoom=await zoom()
 const thumbs=page.locator('.pdf-thumbs')
 const sidebarWidth=()=>thumbs.evaluate(el=>el.getBoundingClientRect().width)
 const initialWidth=await sidebarWidth()
 const divider=await page.locator('.pdf-side-resizer').boundingBox()
 assert.ok(divider)
 const x=divider.x+divider.width/2,y=divider.y+divider.height/2
 await page.mouse.move(x,y)
 await page.mouse.down()
 await page.mouse.move(x+60,y)
 await page.mouse.up()
 await expect.poll(sidebarWidth).toBe(initialWidth+60)
 await f.files.renameFile(f.alice.token,files[0].fileId,'Renamed.pdf')
 await open(0)
 await expect.poll(sidebarWidth).toBe(initialWidth+60)
 await expect.poll(zoom).toBe(custom)
 await expect.poll(()=>scroll.evaluate(el=>Math.abs(el.scrollTop-420))).toBeLessThan(4)
 await page.goto('about:blank')
 await page.context().clearCookies()
 await login('bob')
 await setDefault('last')
 // Older web versions kept every account's reading positions in one browser-wide map.
 await page.evaluate(id=>{
  localStorage.setItem('genoffice-pdf-view-state',JSON.stringify({
   ['/web-pdf/'+id+'/zoom-3.pdf']:{page:2,frac:0.5,scale:0.4,fitMode:null,at:Date.now()},
  }))
 },files[3].fileId)
 await open(3)
 await expect.poll(sidebarWidth).toBe(initialWidth)
 await expect.poll(zoom).toBe(widthZoom)
 assert.equal((await f.preferences.get(f.alice.token)).pdfDefaultZoom,'width')
})

test('native Web PDF saves a reduced PDF to the selected folder without leaving the source',{skip:!directory,timeout:65000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const workspace=createWorkspaceService(f.transactions)
 const folder=await workspace.createFolder(f.alice.token,{name:'Compressed scans',parentId:null})
 const pdf=await PDFDocument.create(),sheet=pdf.addPage([400,300])
 sheet.drawText('Keep selectable source text',{x:30,y:260})
 const uncompressed=deflateSync(Buffer.from('q Q\n'.repeat(25000)),{level:0})
 sheet.node.addContentStream(pdf.context.register(PDFRawStream.of(pdf.context.obj({Filter:'FlateDecode',Length:uncompressed.length}),uncompressed)))
 const scan=new PNG({width:3000,height:100});scan.data.fill(180)
 const image=await pdf.embedPng(PNG.sync.write(scan));sheet.drawImage(image,{x:30,y:100,width:300,height:10})
 const original=Buffer.from(await pdf.save()),{file}=await importFile(f,f.alice.token,original,'Scan draft.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext({viewport:{width:1420,height:900},acceptDownloads:true})
 const page=await context.newPage()
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const source=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 await expect(source.locator('html')).toHaveAttribute('data-document-loading','ready')
 await source.getByRole('button',{name:'Pages',exact:true}).click()
 await source.getByRole('button',{name:'Rotate right',exact:true}).click()
 const dirty=source.locator('.dyoffice-pdf-persistence-state')
 await expect(dirty).toHaveAttribute('data-dirty','true')
 const reduce=source.getByRole('button',{name:'Reduce file size',exact:true})
 await expect(reduce).toBeEnabled({timeout:2500})
 const destination=source.getByRole('dialog',{name:'Save a copy to your workspace'})
 const reductions=[]
 page.on('request',request=>{if(request.url().endsWith('/pdf/reduce-size'))reductions.push(request.url())})
 await reduce.click()
 await expect(destination.getByRole('textbox',{name:'File name'})).toHaveValue('Scan draft-small.pdf',{timeout:5000})
 await destination.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal(reductions.length,0)

 await reduce.click()
 await destination.getByRole('textbox',{name:'File name'}).fill('Compact scan')
 await destination.getByRole('combobox',{name:'Folder',exact:true}).selectOption(folder.id)
 const finishes=[]
 let published
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(finishes.length!==1)return route.continue()
  const committed=await route.fetch()
  assert.equal(committed.status(),200)
  published=(await committed.json()).file
  await route.abort()
 })
 await destination.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=source.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:20000})
 await confirm.click()
 await expect(confirm).toHaveCount(0)
 await expect(source.getByText('Copy saved.',{exact:true})).toBeVisible()
 assert.ok(published)
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 assert.equal(reductions.length,1)
 await expect(page.getByRole('tab',{name:'Scan draft.pdf',exact:true})).toHaveAttribute('aria-selected','true')
 await expect(page.getByRole('tab',{name:'Compact scan.pdf',exact:true})).toHaveCount(0)
 const copies=(await workspace.listFiles(f.alice.token,{folderId:folder.id})).files
 assert.deepEqual(copies.map(entry=>[entry.id,entry.name]),[[published.fileId,'Compact scan.pdf']])
 const bytes=await f.files.readFile(f.alice.token,published.fileId,published.revision),copy=await PDFDocument.load(bytes)
 assert.ok(bytes.length<original.length/3)
 assert.equal(copy.getPageCount(),1)
 assert.equal(copy.getPage(0).getRotation().angle,0)
 assert.ok((await readPdfLeafObjects(bytes)).some(item=>item.type===1&&item.text.includes('Keep selectable source text')))
 assert.ok(copy.context.enumerateIndirectObjects().some(([,obj])=>obj instanceof PDFRawStream&&String(obj.dict.get(PDFName.of('Subtype')))==='/Image'&&String(obj.dict.get(PDFName.of('Width')))==='2480'))
 await expect(dirty).toHaveAttribute('data-dirty','true')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)

 const compact=published
 const fresh=await context.newPage()
 await stubHomeHero(fresh)
 await fresh.goto(origin+'/#/file/'+compact.fileId)
 const compactEditor=fresh.frameLocator(`iframe[data-document-id="${compact.fileId}"]`)
 await expect(compactEditor.locator('html')).toHaveAttribute('data-document-loading','ready')
 await compactEditor.getByRole('button',{name:'Pages',exact:true}).click()
 await compactEditor.getByRole('button',{name:'Reduce file size',exact:true}).click()
 await compactEditor.getByRole('dialog',{name:'Save a copy to your workspace'}).getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(compactEditor.getByText('This file is already small; nothing to squeeze')).toBeVisible({timeout:18000})
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,2)
 assert.equal((await f.files.openFile(f.alice.token,compact.fileId)).file.revision,compact.revision)

 const standalone=await context.newPage()
 await standalone.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(standalone.locator('html')).toHaveAttribute('data-document-loading','ready')
 await standalone.getByRole('button',{name:'Pages',exact:true}).click()
 const [download]=await Promise.all([
  standalone.waitForEvent('download',{timeout:18000}),
  standalone.getByRole('button',{name:'Reduce file size',exact:true}).click(),
 ])
 assert.equal(download.suggestedFilename(),'Scan draft-small.pdf')
 assert.ok((await readFile(await download.path())).length<original.length/3)

 const currentCsrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 const postReduction=(fileId,revision)=>page.request.post(origin+'/api/v1/files/'+fileId+'/pdf/reduce-size',{
  headers:{origin,'x-csrf-token':currentCsrf.csrfToken},data:{revision},
 })
 assert.equal((await postReduction(file.fileId,compact.revision)).status(),409)
 const form=await PDFDocument.create()
 form.addPage([300,300])
 const fields=form.getForm()
 fields.acroForm.dict.set(PDFName.of('XFA'),form.context.register(form.context.flateStream('<xdp/>')))
 const unsupported=(await importFile(f,f.alice.token,Buffer.from(await form.save({updateFieldAppearances:false})),'xfa.pdf')).file
 assert.equal((await postReduction(unsupported.fileId,unsupported.revision)).status(),400)
})

test('native Web PDF ribbon imports fillable pages with duplicate field names',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const target=await PDFDocument.create(),targetPage=target.addPage([400,300])
 targetPage.drawText('Target page')
 const existing=target.getForm().createTextField('contact')
 existing.addToPage(targetPage,{x:35,y:200,width:150,height:20});existing.setText('Existing name')
 const original=Buffer.from(await target.save()),{file}=await importFile(f,f.alice.token,original,'destination.pdf')
 const donor=await PDFDocument.create(),source=donor.addPage([400,300]),form=donor.getForm()
 const field=form.createTextField('contact')
 field.addToPage(source,{x:35,y:200,width:150,height:20});field.setText('Taylor Chen')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:1000}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Import pages',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'Import PDF pages',exact:true})
 await dialog.getByLabel('Choose source PDF').setInputFiles({name:'form.pdf',mimeType:'application/pdf',buffer:Buffer.from(await donor.save())})
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await dialog.getByRole('button',{name:'Import and save',exact:true}).click()
 await expect.poll(head,{timeout:20000}).not.toBe(file.revision)
 const importedRevision=await head(),contact=page.locator('.pdf-form-layer input[title="contact_2"]')
 await expect(contact).toHaveValue('Taylor Chen',{timeout:15000})
 await contact.fill('Grace Hopper')
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.keyboard.press('Control+s')
 await expect.poll(head,{timeout:18000}).not.toBe(importedRevision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 const savedField=saved.getForm().getTextField('contact_2')
 assert.equal(saved.getPageCount(),2)
 assert.equal(savedField.getText(),'Grace Hopper')
 assert.equal(saved.getForm().getTextField('contact').getText(),'Existing name')
 assert.deepEqual(savedField.acroField.getWidgets().map(widget=>String(widget.P())),[String(saved.getPage(1).ref)])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Web PDF ribbon replaces and imports workspace and local pages with revision undo',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create(),replacement=await PDFDocument.create()
 for(const width of [400,500,600,700,800])pdf.addPage([width,300]).drawText('Original '+width,{x:35,y:250})
 for(const width of [310,320])replacement.addPage([width,300]).drawText('Replacement '+width,{x:35,y:250})
 const originalForm=pdf.getForm(),customer=originalForm.createTextField('customer')
 for(const index of [2,3])customer.addToPage(pdf.getPage(index),{x:35,y:105,width:140,height:20})
 customer.setText('Ada Lovelace')
 const removedField=originalForm.createTextField('obsolete')
 removedField.addToPage(pdf.getPage(4),{x:35,y:105,width:140,height:20})
 removedField.setText('Removed with the page')
 const existingFrom=pdf.getPage(1)
 existingFrom.node.addAnnot(pdf.context.register(pdf.context.obj({
  Type:'Annot',Subtype:'Link',Rect:[30,236,160,275],Dest:[2,'Fit'],
 })))
 const [replacementFrom,replacementTo]=replacement.getPages()
 replacementFrom.node.addAnnot(replacement.context.register(replacement.context.obj({
  Type:'Annot',Subtype:'Link',Rect:[30,236,190,274],Dest:[replacementTo.ref,'Fit'],
 })))
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'replace-ribbon.pdf')
 const replacementBytes=Buffer.from(await replacement.save())
 const {file:workspaceReplacement}=await importFile(f,f.alice.token,replacementBytes,'replacement.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:900}})
 const errors=[],saveResponses=[]
 page.on('pageerror',error=>errors.push(error.message))
 page.on('response',response=>{
  const path=new URL(response.url()).pathname
  if(path.endsWith('/pdf/apply-ops')||path.endsWith('/commits'))saveResponses.push([path.split('/').at(-1),response.status()])
 })
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 const action=page.getByRole('button',{name:'Replace pages',exact:true})
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const readSaved=async revision=>PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))
 const widths=async revision=>(await readSaved(revision)).getPages().map(p=>p.getWidth())
 const verifyForm=async(revision,pageIndex)=>{
  const saved=await readSaved(revision),form=saved.getForm()
  assert.deepEqual(form.getFields().map(field=>field.getName()),['customer'])
  const field=form.getTextField('customer')
  assert.equal(field.getText(),'Ada Lovelace')
  assert.deepEqual(field.acroField.getWidgets().map(widget=>String(widget.P())),[String(saved.getPage(pageIndex).ref)])
 }
 async function verifySavedJump(revision,from,to){
  const stored=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))
  const annotation=stored.getPage(from).node.Annots().lookup(0,PDFDict)
  assert.equal(String(annotation.lookup(PDFName.of('Dest'),PDFArray).get(0)),String(stored.getPage(to).ref))
 }
 async function chooseTargets(range){
  await action.click()
  const targets=page.getByPlaceholder(/Pages to replace/)
  await targets.fill(range)
  await targets.press('Enter')
  return page.getByRole('dialog',{name:`Replace pages ${range.replace(',', ', ')}`,exact:true})
 }
 async function chooseWorkspaceSource(dialog,source){
  await dialog.getByRole('button',{name:'Choose from workspace…',exact:true}).click()
  const picker=page.getByRole('dialog',{name:'Select a source PDF',exact:true})
  await picker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(source.fileId)
  const [response]=await Promise.all([
   page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${source.fileId}/content`),
   picker.getByRole('button',{name:'Use selected file',exact:true}).click(),
  ])
  assert.ok(response.ok())
  assert.equal(new URL(response.url()).searchParams.get('revision'),source.revision)
 }
 const canceled=await chooseTargets('2')
 try{await expect(canceled).toBeVisible({timeout:10000})}
 catch(error){
  t.diagnostic(JSON.stringify({errors,dialogs:await page.locator('dialog,.pdf-modal,.pdf-toast').allTextContents(),status:await page.locator('.dyoffice-pdf-persistence-state').getAttribute('title')}))
  throw error
 }
 await canceled.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal(await head(),file.revision)

 await page.getByRole('button',{name:'Delete page',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const dialog=await chooseTargets('2,4')
 try{await expect(dialog).toBeVisible({timeout:12000})}
 catch(error){
  t.diagnostic(JSON.stringify({errors,saveResponses,dialogs:await page.locator('dialog,.pdf-modal,.pdf-toast').allTextContents()}))
  throw error
 }
 const flushed=await head()
 assert.notEqual(flushed,file.revision)
 assert.deepEqual(await widths(flushed),[500,600,700,800])
 await verifySavedJump(flushed,0,1)
 const confirm=dialog.getByRole('button',{name:'Replace and save',exact:true})
 await expect(confirm).toBeDisabled()
 await dialog.getByRole('button',{name:'Choose from workspace…',exact:true}).click()
 await page.getByRole('dialog',{name:'Select a source PDF',exact:true}).getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(confirm).toBeDisabled()
 await chooseWorkspaceSource(dialog,workspaceReplacement)
 await expect(confirm).toBeEnabled()
 assert.equal(await head(),flushed)
 await confirm.click()
 await expect.poll(head,{timeout:12000}).not.toBe(flushed)
 assert.deepEqual(await widths(await head()),[500,310,320,700])
 await verifySavedJump(await head(),0,1)
 await verifySavedJump(await head(),1,2)
 await expect(action).toBeEnabled()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')

 const importAction=page.getByRole('button',{name:'Import pages',exact:true})
 const importDialog=page.getByRole('dialog',{name:'Import PDF pages',exact:true})
 const replaced=await head()
 await verifyForm(replaced,3)
 await importAction.click()
 await expect(importDialog).toBeVisible({timeout:8000})
 await importDialog.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal(await head(),replaced)

 await page.getByRole('button',{name:'Delete page',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await importAction.click()
 await expect(importDialog.getByText(/after page 1/)).toBeVisible({timeout:12000})
 const importBase=await head()
 assert.notEqual(importBase,replaced)
 assert.deepEqual(await widths(importBase),[310,320,700])
 const source=await PDFDocument.create()
 for(const width of [210,220])source.addPage([width,300]).drawText('Imported '+width,{x:35,y:250})
 const [importFrom,importTo]=source.getPages()
 const importName=PDFString.of('Imported second page')
 source.catalog.set(PDFName.of('Names'),source.context.obj({
  Dests:{Names:[importName,[importTo.ref,'XYZ',0,280,null]]},
 }))
 importFrom.node.addAnnot(source.context.register(source.context.obj({
  Type:'Annot',Subtype:'Link',Rect:[30,236,190,274],Dest:importName,
 })))
 const sourceFile={name:'import.pdf',mimeType:'application/pdf',buffer:Buffer.from(await source.save())}
 const {file:workspaceImport}=await importFile(f,f.alice.token,sourceFile.buffer,sourceFile.name)
 await chooseWorkspaceSource(importDialog,workspaceImport)
 assert.equal(await head(),importBase)
 await importDialog.getByRole('button',{name:'Import and save',exact:true}).click()
 await expect.poll(head,{timeout:12000}).not.toBe(importBase)
 assert.deepEqual(await widths(await head()),[310,210,220,320,700])
 await expect(importAction).toBeEnabled()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')

 const imported=await head()
 await verifyForm(imported,4)
 await verifySavedJump(imported,1,2)
 const thumbnails=page.locator('.pdf-thumbs')
 await thumbnails.evaluate(list=>{list.scrollTop=0})
 await thumbnails.click({button:'right',position:{x:4,y:4}})
 await page.locator('.thumb-menu').getByRole('button',{name:'Import pages',exact:true}).click()
 await expect(importDialog.getByText(/before the first page/)).toBeVisible()
 await importDialog.getByLabel('Choose source PDF').setInputFiles(sourceFile)
 await importDialog.getByRole('button',{name:'Import and save',exact:true}).click()
 await expect.poll(head,{timeout:12000}).not.toBe(imported)
 assert.deepEqual(await widths(await head()),[210,220,310,210,220,320,700])
 await expect(importAction).toBeEnabled()
 const prepended=await head()
 await verifyForm(prepended,6)
 const undo=page.getByRole('button',{name:/^Undo \(/})
 const redo=page.getByRole('button',{name:/^Redo \(/})
 const csrfForHistory=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 async function replay(button,target,parent){
  await expect(button).toBeEnabled({timeout:3500})
  await button.click()
  await expect.poll(head,{timeout:12000}).not.toBe(parent)
  const restored=await head()
  assert.notEqual(restored,target)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,restored),await f.files.readFile(f.alice.token,file.fileId,target))
  const response=await page.request.get(origin+'/api/v1/files/'+file.fileId+'/revisions',{headers:{'x-csrf-token':csrfForHistory.csrfToken}})
  assert.ok(response.ok())
  const receipt=(await response.json()).revisions.find(row=>row.revision===restored)
  assert.ok(receipt)
  assert.equal(receipt.parentRevision,parent)
  assert.equal(receipt.restoredFrom,target)
  await expect(importAction).toBeEnabled()
  return restored
 }
 const undidPrepend=await replay(undo,imported,prepended)
 const undidImport=await replay(undo,importBase,undidPrepend)
 await expect(undo).toBeDisabled()
 const redidImport=await replay(redo,imported,undidImport)
 const redidPrepend=await replay(redo,prepended,redidImport)
 await expect(redo).toBeDisabled()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 const dirty=page.locator('.dyoffice-pdf-persistence-state')
 await expect(dirty).toHaveAttribute('data-dirty','true')
 await undo.click()
 await expect(dirty).toHaveAttribute('data-dirty','false')
 assert.equal(await head(),redidPrepend)
 await replay(undo,imported,redidPrepend)
 await page.getByRole('button',{name:'Home',exact:true}).click()
 await page.locator('.pdf-page[data-page="1"] .pdf-link').click()
 await expect(page.locator('.tb-page-input')).toHaveValue('3')
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 assert.deepEqual(await f.files.readFile(f.alice.token,workspaceReplacement.fileId,workspaceReplacement.revision),replacementBytes)
 assert.deepEqual(await f.files.readFile(f.alice.token,workspaceImport.fileId,workspaceImport.revision),sourceFile.buffer)
 assert.equal((await f.files.openFile(f.alice.token,workspaceReplacement.fileId)).file.revision,workspaceReplacement.revision)
 assert.equal((await f.files.openFile(f.alice.token,workspaceImport.fileId)).file.revision,workspaceImport.revision)
 assert.deepEqual(errors,[])
})

test('native Web PDF ribbon crops and resizes saved form pages',{skip:!directory,timeout:70000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 for(const width of [400,500])pdf.addPage([width,300]).drawText('Original page '+width,{x:120,y:200})
 const customer=pdf.getForm().createTextField('customer')
 customer.setText('Ada Lovelace')
 customer.addToPage(pdf.getPage(0),{x:140,y:80,width:150,height:28})
 const fillKey=PDFName.of('GenOfficeStaticFormFills')
 const staticFill={id:'resize-static',kind:'text',pageIndex:0,rect:[140,130,215,157],text:'Original entry',fontSize:14,color:'#111111',align:'left'}
 const png=new PNG({width:3,height:3});png.data.fill(255)
 const picture=await pdf.embedPng(PNG.sync.write(png))
 pdf.getPage(0).drawImage(picture,{x:140,y:130,width:75,height:27})
 pdf.catalog.set(fillKey,PDFHexString.fromText(JSON.stringify([staticFill])))
 const readFills=doc=>JSON.parse(doc.catalog.lookup(fillKey).decodeText())
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'geometry.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:900}})
 const errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const ribbon=page.getByRole('button',{name:'Pages',exact:true})
 const cropButton=page.getByRole('button',{name:'Crop pages',exact:true})
 const dialog=page.getByRole('dialog')
 const selectCrop=async()=>{
  await cropButton.click()
  const preview=dialog.locator('img')
  await expect(preview).toBeVisible()
  const box=await preview.boundingBox()
  await page.mouse.move(box.x+1,box.y+1)
  await page.mouse.down()
  await page.mouse.move(box.x+box.width/4,box.y+box.height/5,{steps:5})
  await page.mouse.up()
 }
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const saved=async revision=>PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))
 await ribbon.click()
 await selectCrop()
 await dialog.getByRole('button',{name:'Apply',exact:true}).click()
 await expect.poll(head,{timeout:12000}).not.toBe(file.revision)
 const croppedRevision=await head(),cropped=await saved(croppedRevision)
 assert.equal(cropped.getForm().getTextField('customer').getText(),'Ada Lovelace')
 const kept=cropped.getPage(0).getCropBox()
 assert.ok(Math.abs(kept.x-100)<2&&Math.abs(kept.height-240)<2,JSON.stringify(kept))
 assert.deepEqual(cropped.getPage(1).getCropBox(),{x:0,y:0,width:500,height:300})
 assert.deepEqual(readFills(cropped),[staticFill])
 await expect(cropButton).toBeEnabled()

 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.getByRole('button',{name:'Page size',exact:true}).click()
 await page.locator('.pdf-modal').getByRole('button',{name:'A5',exact:true}).click()
 await expect.poll(async()=>{
  const current=await saved(await head())
  return current.getPages().map(p=>[p.getWidth(),p.getHeight(),p.getRotation().angle])
 },{timeout:18000}).toEqual([[595,420,90],[420,595,0]])
 const resized=await saved(await head())
 assert.equal(resized.getForm().getTextField('customer').getText(),'Ada Lovelace')
 const resizedFill={...staticFill,rect:staticFill.rect.map(coordinate=>coordinate*1.4)}
 assert.deepEqual(readFills(resized),[resizedFill])
 await expect(cropButton).toBeEnabled()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')

 const resizedRevision=await head()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 await selectCrop()
 await page.keyboard.press('Control+s')
 await expect.poll(head,{timeout:12000}).not.toBe(resizedRevision)
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')
 const rotatedRevision=await head()
 await dialog.getByRole('button',{name:'Apply',exact:true}).click()
 await expect(page.getByText('The page changed. Open the crop preview again.',{exact:true})).toBeVisible()
 assert.equal(await head(),rotatedRevision)
 const input=page.locator('.pdf-form-layer input[title="customer"]')
 await expect(input).toHaveValue('Ada Lovelace')
 await input.fill('Grace Hopper')
 await page.getByRole('button',{name:'Fill Form',exact:true}).click()
 await page.locator('.pdf-page[data-page="0"] .pdf-imgedit-hit').click({timeout:10000})
 await page.locator('.pdf-del-popup').getByRole('button',{name:'Edit text',exact:true}).click()
 const editor=page.getByPlaceholder('Enter the text to place',{exact:true})
 await expect(editor).toHaveValue('Original entry')
 await editor.fill('Edited after resize')
 await page.locator('.pdf-modal').getByRole('button',{name:'OK',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const staged=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${file.fileId}/pdf/apply-ops/uploads`,{timeout:15000})
 await page.getByRole('button',{name:'Save',exact:true}).click()
 const stagedResult=await staged
 assert.ok(stagedResult.ok(),await stagedResult.text())
 await expect.poll(head,{timeout:14000}).not.toBe(rotatedRevision)
 const edited=await saved(await head())
 assert.equal(edited.getForm().getTextField('customer').getText(),'Grace Hopper')
 assert.deepEqual(edited.getForm().getTextField('customer').acroField.getWidgets()[0].getRectangle(),resized.getForm().getTextField('customer').acroField.getWidgets()[0].getRectangle())
 assert.deepEqual(readFills(edited),[{...resizedFill,text:'Edited after resize'}])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 assert.deepEqual(errors,[])
})

test('native Web PDF converts to editable Word Excel and PowerPoint downloads',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 pdf.addPage([600,800]).drawText('Quarterly revenue example',{x:65,y:710,size:18})
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'Quarterly report.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,assistantChannels:true})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:820},acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 for(const [label,extension,part] of [
  ['Word','docx','word/document.xml'],
  ['Excel','xlsx','xl/worksheets/sheet1.xml'],
  ['PPT','pptx','ppt/slides/slide1.xml'],
 ]){
  await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
  const action=page.getByRole('button',{name:'PDF to '+label,exact:true})
  await expect(action).toBeEnabled({timeout:2000})
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:35000}),action.click()])
  assert.equal(download.suggestedFilename(),'Quarterly report.'+extension)
  const result=await JSZip.loadAsync(await readFile(await download.path()))
  assert.match(await result.file(part).async('string'),/Quarterly revenue example/)
 }
 for(const [label,extension] of [['Markdown','md'],['HTML','html']]){
  await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
  const action=page.getByRole('button',{name:'PDF to '+label,exact:true})
  await expect(action).toBeEnabled({timeout:2000})
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:35000}),action.click()])
  assert.equal(download.suggestedFilename(),'Quarterly report.'+extension)
  const result=await readFile(await download.path(),'utf8')
  assert.match(result,/Quarterly revenue example/)
  if(extension==='html')assert.match(result,/<title>Quarterly report<\/title>/)
 }
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)

 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.getByRole('button',{name:'Home',exact:true}).click()
 await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
 const converted=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/pdf/convert-office'))
 const [draftDownload]=await Promise.all([
  page.waitForEvent('download',{timeout:35000}),page.getByRole('button',{name:'PDF to PPT',exact:true}).click(),
 ])
 assert.equal(draftDownload.suggestedFilename(),'Quarterly report.pptx')
 const request=(await converted).postDataJSON()
 assert.equal(request.revision,file.revision)
 assert.deepEqual(request.snapshot.rotations,{'0':90})
 const convertedDraft=await JSZip.loadAsync(await readFile(await draftDownload.path()))
 assert.match(await convertedDraft.file('ppt/presentation.xml').async('string'),/<p:sldSz\b[^>]*cx="10160000"[^>]*cy="7620000"/)
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)

 const other=await browser.newContext()
 try {
  const challenge=await(await other.request.get(origin+'/api/v1/auth/csrf')).json()
  assert.equal((await other.request.post(origin+'/api/v1/auth/login',{
   headers:{origin,'x-csrf-token':challenge.csrfToken},data:{username:'bob',password},
  })).status(),200)
  const proof=await(await other.request.get(origin+'/api/v1/auth/session-proof')).json()
  const denied=await other.request.post(origin+'/api/v1/files/'+file.fileId+'/pdf/convert-office',{
   headers:{origin,'x-csrf-token':proof.csrfToken},data:{revision:file.revision,format:'docx'},
  })
  assert.equal(denied.status(),404)
 } finally { await other.close() }

 const {PDFDocument:NativePDFDocument}=createRequire(new URL('../../../pdf/package.json',import.meta.url))('pdf-lib')
 const protectedPdf=await NativePDFDocument.create()
 protectedPdf.addPage().drawText('Owner-authorized conversion')
 encryptDocument(protectedPdf,{
  userPassword:'',ownerPassword:'export-owner',
  permissions:{printing:true,modifying:false,annotating:false,copying:false},
 })
 const protectedBytes=Buffer.from(await protectedPdf.save({useObjectStreams:false}))
 const protectedId=randomUUID(),protectedRevision=randomUUID(),owner=f.alice.user.id
 const stored=await f.objects.putImmutable(`${f.deploymentId}/${owner}/objects/${protectedRevision}`,protectedBytes)
 // Upload policy forbids encrypted PDFs. Exercise an already stored revision.
 await f.ownerDb.transaction(async db=>{
  await db.query("SELECT set_config('dyoffice.deployment_id',$1,true),set_config('dyoffice.user_id',$2,true)",[f.deploymentId,owner])
  const {rows:[workspace]}=await db.query('SELECT id FROM workspaces WHERE deployment_id=$1 AND owner_id=$2',[f.deploymentId,owner])
  await db.query("INSERT INTO files(id,deployment_id,owner_id,workspace_id,name,format,current_revision) VALUES($1,$2,$3,$4,'Protected report.pdf','pdf',$5)",[protectedId,f.deploymentId,owner,workspace.id,protectedRevision])
  await db.query('INSERT INTO file_revisions(id,deployment_id,owner_id,file_id,object_key,sha256,size) VALUES($1,$2,$3,$4,$5,$6,$7)',[protectedRevision,f.deploymentId,owner,protectedId,stored.key,stored.sha256,stored.size])
 })
 await page.goto(origin+'/native-pdf/?fileId='+protectedId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
 await page.getByRole('button',{name:'PDF to Word',exact:true}).click()
 const authorization=page.getByRole('dialog',{name:'Enter the PDF owner password'})
 await expect(authorization).toBeVisible()
 await authorization.locator('input').fill('incorrect')
 await authorization.getByRole('button',{name:'Convert',exact:true}).click()
 await expect(authorization.getByRole('alert')).toBeVisible()
 await authorization.locator('input').fill('export-owner')
 const [authorized]=await Promise.all([
  page.waitForEvent('download',{timeout:35000}),authorization.getByRole('button',{name:'Convert',exact:true}).click(),
 ])
 assert.equal(authorized.suggestedFilename(),'Protected report.docx')
 const authorizedDocx=await JSZip.loadAsync(await readFile(await authorized.path()))
 assert.match(await authorizedDocx.file('word/document.xml').async('string'),/Owner-authorized conversion/)
 assert.deepEqual(await f.files.readFile(f.alice.token,protectedId,protectedRevision),protectedBytes)

 const channels=createAssistantChannelService({transactions:f.transactions,credentialKey:f.csrfKey})
 const {conversationId}=await channels.createConversation(f.alice.token,{fileId:file.fileId})
 const {memberToken}=await channels.issueDshToken(f.alice.token,conversationId,60,false,true)
 const {ticket}=await channels.issueEditTicket(memberToken,file.fileId,undefined)
 const guest=await browser.newContext()
 try {
  const redeemed=await guest.request.post(origin+'/dsh-edit/redeem',{headers:{origin},data:{ticket}})
  assert.equal(redeemed.status(),200)
  const referer=origin+(await redeemed.json()).url
  const proof=await(await guest.request.get(origin+'/api/v1/auth/session-proof',{headers:{referer}})).json()
  const convert=(id,revision)=>guest.request.post(origin+'/api/v1/files/'+id+'/pdf/convert-office',{
   headers:{origin,referer,'x-csrf-token':proof.csrfToken},data:{revision,format:'docx'},
  })
  const result=await convert(file.fileId,file.revision)
  assert.equal(result.status(),200)
  const guestDocx=await JSZip.loadAsync(await result.body())
  assert.match(await guestDocx.file('word/document.xml').async('string'),/Quarterly revenue example/)
  assert.equal((await convert(protectedId,protectedRevision)).status(),404)
 } finally { await guest.close() }
})

test('native Web PDF opens an internal link at its explicit destination',{skip:!directory,timeout:60000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
 const pdf=await PDFDocument.create()
 const source=pdf.addPage([600,800]),target=pdf.addPage([600,2400])
 // Leave enough room below the XYZ target to align it even in a tall viewport.
 pdf.addPage([600,2400])
 const last=pdf.addPage([1800,120])
 last.drawText('End of report',{x:40,y:60,size:18})
 const outline=pdf.context.obj({Type:'Outlines',Count:1}),rootRef=pdf.context.register(outline)
 const bookmark=pdf.context.register(pdf.context.obj({
  Title:PDFString.of('Short final page'),Parent:rootRef,Dest:[last.ref,'Fit'],
 }))
 outline.set(PDFName.of('First'),bookmark)
 outline.set(PDFName.of('Last'),bookmark)
 pdf.catalog.set(PDFName.of('Outlines'),rootRef)
 source.drawText('Go to the marked location',{x:60,y:718,size:17})
 target.drawText('Marked location',{x:60,y:280,size:20})
 const link=pdf.context.register(pdf.context.obj({
  Type:'Annot',Subtype:'Link',Rect:[55,702,478,745],Border:[0,0,0],
  Dest:[target.ref,PDFName.of('XYZ'),0,300,null],
 }))
 source.node.set(PDFName.of('Annots'),pdf.context.obj([link]))
 const {file}=await importFile(f,f.alice.token,Buffer.from(await pdf.save()),'internal-link.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1280,height:720}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.locator('.pdf-page[data-page="0"] .pdf-link').click()
 const markedLocation=page.locator('.pdf-page[data-page="1"] .textLayer').getByText('Marked location',{exact:true})
 await expect(markedLocation).toBeInViewport()
 await expect.poll(()=>markedLocation.evaluate(mark=>Math.abs(
  mark.getBoundingClientRect().top-document.querySelector('.pdf-scroll').getBoundingClientRect().top,
 ))).toBeLessThan(60)
 await expect(page.locator('.tb-page-input')).toHaveValue('2')
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Outline',exact:true}).click()
 await page.getByRole('treeitem',{name:'Short final page',exact:true}).click()
 const end=page.locator('.pdf-page[data-page="3"]')
 await expect(end).toBeInViewport({ratio:0.95})
 // The viewport still contains most of the preceding page after the Fit jump.
 await expect(page.locator('.pdf-page[data-page="2"]')).toBeInViewport()
 await expect(page.locator('.tb-page-input')).toHaveValue('4')
 await page.locator('.pdf-scroll').evaluate(el=>{el.scrollTop=0})
 await expect(page.locator('.tb-page-input')).toHaveValue('1')
})

async function editBeforePdfReceipt(page,file,head,previous,edit){
 const commits=`**/api/v1/files/${file.fileId}/commits`
 let releaseReceipt
 const heldReceipt=new Promise(resolve=>{releaseReceipt=resolve})
 const committed=Promise.withResolvers()
 await page.route(commits,async route=>{
  try{
   const response=await route.fetch()
   assert.ok(response.ok(),await response.text())
   committed.resolve()
   await heldReceipt
   await route.fulfill({response})
  }catch(error){committed.reject(error);throw error}
 },{times:1})
 try{
  await page.keyboard.press('ControlOrMeta+s')
  await committed.promise
  const revision=await head()
  assert.notEqual(revision,previous)
  await edit()
  const receipt=page.waitForResponse(commits)
  releaseReceipt()
  await receipt
  return revision
 }finally{releaseReceipt()}
}

test('native Web PDF autosaves after a manual save and follows live workspace preferences',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:true,showAssistant:false})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300]).drawText('Review original')
 pdf.addPage([360,400]).drawText('Review appendix')
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'Autosave review.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const uiDirty=value=>expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty',String(value))
 const button=name=>page.getByRole('button',{name,exact:true})
 const head=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const rotation=async revision=>(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))).getPage(0).getRotation().angle
 const blur=()=>page.evaluate(()=>window.dispatchEvent(new FocusEvent('blur')))
 const prepare=request=>request.method()==='POST'&&new URL(request.url()).pathname===`/api/v1/files/${file.fileId}/pdf/apply-ops/uploads`
 const blurWithoutSave=async revision=>{
  await assert.rejects(Promise.all([page.waitForRequest(prepare,{timeout:750}),blur()]),{name:'TimeoutError'})
  assert.equal(await head(),revision)
  await uiDirty(true)
 }
 const rotate=async()=>{await button('Rotate right').click();await uiDirty(true)}
 const saveManually=async previous=>{
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(head,{timeout:12000}).not.toBe(previous)
  await uiDirty(false)
  return head()
 }
 await ready()
 await button('Pages').click()
 await rotate()
 await blurWithoutSave(file.revision)
 const manual=await saveManually(file.revision)
 assert.equal(await rotation(manual),90)

 await rotate()
 const preferenceRead=request=>request.method()==='GET'&&new URL(request.url()).pathname==='/api/v1/preferences'
 let releasePreference
 const heldPreference=new Promise(resolve=>{releasePreference=resolve})
 await page.route('**/api/v1/preferences',async route=>{await heldPreference;await route.continue()},{times:1})
 const copy=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 try{
  await Promise.all([page.waitForRequest(preferenceRead),blur()])
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await expect(copy).toBeVisible()
  const read=page.waitForResponse(response=>preferenceRead(response.request())&&response.ok())
  releasePreference()
  await read
 }finally{releasePreference()}
 await blurWithoutSave(manual)
 await copy.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(copy).toHaveCount(0)
 await Promise.all([page.waitForRequest(prepare,{timeout:10000}),blur()])
 await expect.poll(head,{timeout:12000}).not.toBe(manual)
 await uiDirty(false)
 const auto=await head()
 assert.equal(await rotation(auto),180)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)

 await f.preferences.update(f.alice.token,{autoSave:false})
 await rotate()
 await blurWithoutSave(auto)
 await f.preferences.update(f.alice.token,{autoSave:true})
 await Promise.all([page.waitForRequest(prepare,{timeout:10000}),blur()])
 await expect.poll(head,{timeout:12000}).not.toBe(auto)
 await uiDirty(false)
 const beforeRotation=await head()
 assert.equal(await rotation(beforeRotation),270)

 // Reverse a rotation after the server commits but before the editor receives the receipt.
 await f.preferences.update(f.alice.token,{autoSave:false})
 await rotate()
 const rotatedRevision=await editBeforePdfReceipt(page,file,head,beforeRotation,()=>button('Rotate left').click())
 assert.equal(await rotation(rotatedRevision),0)
 await uiDirty(true)
 const restored=await saveManually(rotatedRevision)
 assert.equal(await rotation(restored),270)
 assert.equal(await rotation(rotatedRevision),0)

 const pageWidths=async revision=>(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))).getPages().map(p=>p.getWidth())
 await button('Reverse order').click()
 const reversed=await editBeforePdfReceipt(page,file,head,restored,()=>page.keyboard.press('ControlOrMeta+z'))
 assert.deepEqual(await pageWidths(reversed),[360,240])
 await uiDirty(true)
 const ordered=await saveManually(reversed)
 assert.deepEqual(await pageWidths(ordered),[240,360])
 assert.deepEqual(await pageWidths(reversed),[360,240])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

for(const preselected of [true,false])test('PDF restores form values undone while the save receipt is pending with '+(preselected?'selected':'empty')+' options',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 const first=pdf.addPage([240,300])
 first.drawText('Review original')
 const status=pdf.getForm().createTextField('Review status')
 status.setText('Pending')
 status.addToPage(first,{x:20,y:60,width:180,height:25})
 const verified=pdf.getForm().createCheckBox('Verified')
 verified.addToPage(first,{x:20,y:100,width:16,height:16})
 const route=pdf.getForm().createRadioGroup('Review route')
 route.addOptionToPage('Standard',first,{x:65,y:100,width:18,height:18})
 route.addOptionToPage('Urgent',first,{x:100,y:100,width:18,height:18})
 if(preselected)route.select('Standard')
 const owner=pdf.getForm().createDropdown('Owner')
 owner.addOptions(['R','M'])
 if(preselected)owner.select('R')
 owner.addToPage(first,{x:20,y:145,width:180,height:25})
 owner.acroField.setOptions(['Reviewer','Manager'].map((label,index)=>({value:PDFHexString.fromText(index?'M':'R'),display:PDFHexString.fromText(label)})))
 const regions=pdf.getForm().createOptionList('Regions')
 regions.addOptions(['North','Central','South'])
 regions.enableMultiselect()
 if(preselected)regions.select(['North','South'])
 regions.addToPage(first,{x:20,y:190,width:180,height:70})
 regions.acroField.setOptions(regions.getOptions().map(value=>({value:PDFHexString.fromText(value),display:PDFHexString.fromText(value+' district')})))
 const department=pdf.getForm().createDropdown('Department')
 department.addOptions(['Operations','Legal'])
 department.enableEditing()
 if(preselected)department.select('Operations')
 department.addToPage(first,{x:20,y:15,width:180,height:25})
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'Review form.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const uiDirty=value=>expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty',String(value),{timeout:15000})
 const head=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await ready()
 const field=page.locator('.pdf-form-layer input[title="Review status"]')
 const checkbox=page.locator('.pdf-form-layer input[title="Verified"]')
 const radios=page.getByRole('radio',{name:'Review route'})
 const owners=page.getByRole('button',{name:'Owner',exact:true})
 const regionList=page.getByRole('listbox',{name:'Regions',exact:true})
 const departmentInput=page.getByRole('combobox',{name:'Department',exact:true})
 const formValues=async revision=>{
  const form=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))).getForm()
  return [form.getTextField('Review status').getText(),form.getCheckBox('Verified').isChecked(),form.getRadioGroup('Review route').getSelected(),form.getDropdown('Owner').getSelected(),form.getOptionList('Regions').getSelected(),form.getDropdown('Department').getSelected()]
 }
 await expect(field).toHaveValue('Pending')
 await field.fill('Approved')
 await checkbox.check()
 await expect(radios.first()).toBeChecked({checked:preselected})
 await radios.last().check()
 await owners.click()
 await page.getByRole('option',{name:'Manager',exact:true}).click()
 await expect(regionList).toHaveValues(preselected?['North','South']:[])
 await regionList.selectOption(['Central','South'])
 await departmentInput.fill('现场复核')
 const undo=page.getByRole('button',{name:/^Undo \(/})
 const approved=await editBeforePdfReceipt(page,file,head,file.revision,async()=>{
  for(let edit=0;edit<6;edit++)await undo.click()
 })
 assert.deepEqual(await formValues(approved),['Approved',true,'Urgent',['M'],['Central','South'],['现场复核']])
 await uiDirty(true)
 await expect(field).toHaveValue('Pending')
 await expect(checkbox).not.toBeChecked()
 await expect(radios.first()).toBeChecked({checked:preselected})
 await expect(radios.last()).not.toBeChecked()
 await expect(owners).toHaveText(preselected?'Reviewer':'')
 await expect(regionList).toHaveValues(preselected?['North','South']:[])
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(head,{timeout:12000}).not.toBe(approved)
 await uiDirty(false)
 const undone=await head()
 assert.deepEqual(await formValues(undone),['Pending',false,preselected?'Standard':undefined,preselected?['R']:[],preselected?['North','South']:[],preselected?['Operations']:[]])
 assert.deepEqual(await formValues(approved),['Approved',true,'Urgent',['M'],['Central','South'],['现场复核']])
 await page.reload()
 await expect(departmentInput).toHaveValue(preselected?'Operations':'')
 if(preselected){
  await departmentInput.fill('Operations East')
  await page.getByRole('button',{name:'Save',exact:true}).click()
  await expect.poll(head,{timeout:12000}).not.toBe(undone)
  await uiDirty(false)
  await page.reload()
  await expect(departmentInput).toHaveValue('Operations East')
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

for(const embedded of [false,true])test('native Web PDF Save As recovers the same copy of unsaved page changes in '+(embedded?'the workspace':'a standalone editor'),{skip:!directory,timeout:60000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300]).drawText('Source page')
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'manual-save-as.pdf')
 const workspace=createWorkspaceService(f.transactions)
 const pdfFolder=await workspace.createFolder(f.alice.token,{name:'Review',parentId:null})
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1280,height:720}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 if(embedded)await stubHomeHero(page)
 await page.goto(embedded?origin+'/#/file/'+file.fileId:origin+'/native-pdf/?fileId='+file.fileId)
 const editor=embedded?page.frameLocator(`iframe[data-document-id="${file.fileId}"]`):page
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready')
 const dialog=editor.getByRole('dialog',{name:'Save a copy to your workspace'})
 const name=dialog.getByRole('textbox',{name:'File name'})
 const sourceName=embedded?'Revised report.pdf':'manual-save-as.pdf'
 if(embedded){
  await page.getByRole('tab',{name:'manual-save-as.pdf',exact:true}).dblclick()
  const rename=page.locator('.tab-rename-input')
  await rename.fill('Revised report')
  await rename.press('Enter')
  await expect(page.getByRole('tab',{name:sourceName,exact:true})).toBeVisible()
 }
 const openSaveAs=async()=>{
  await editor.getByRole('button',{name:'File',exact:true}).click()
  const saveAs=editor.locator('#pdf-web-file-menu').getByRole('button',{name:/^Save As/})
  await expect(saveAs).toBeEnabled()
  await saveAs.click()
  await expect(name).toHaveValue(sourceName)
 }
 await openSaveAs()
 const uneditedName='Report-'+'x'.repeat(240)+'📈.pdf'
 await name.fill(uneditedName)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(editor.getByText('Saved copy: '+uneditedName,{exact:true})).toBeVisible({timeout:15000})
 const unedited=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name===uneditedName)
 assert.ok(unedited)
 assert.deepEqual(await f.files.readFile(f.alice.token,unedited.id,unedited.revision),original)
 await editor.getByRole('button',{name:'Pages',exact:true}).click()
 await editor.getByRole('button',{name:'Rotate right',exact:true}).click()
 const persistence=editor.locator('.dyoffice-pdf-persistence-state')
 await expect(persistence).toHaveAttribute('data-dirty','true')
 await openSaveAs()
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(dialog).toHaveCount(0)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,2)
 await workspace.moveFile(f.alice.token,file.fileId,{folderId:pdfFolder.id})
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const rotatedStem='图'.repeat(82)+'📈'
 const rotatedName=rotatedStem+'.pdf'
 await name.fill(rotatedStem+'📈中文.PDF')
 let published
 const finishes=[],posts=[]
 page.on('request',request=>{if(request.method()==='POST')posts.push(new URL(request.url()).pathname)})
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(finishes.length!==1)return route.continue()
  const result=await route.fetch()
  assert.equal(result.status(),200)
  published=(await result.json()).file
  await route.abort()
 })
 await expect(dialog.getByRole('combobox',{name:'Folder',exact:true})).toHaveValue(pdfFolder.id)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=editor.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:10000})
 await confirm.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await expect(dialog).toHaveCount(0)
 assert.ok(published)
 if(embedded){
  const revisionUrl=origin+'/api/v1/files/'+published.fileId+'/revisions/'+published.revision
  await page.route(revisionUrl,route=>route.fulfill({status:503,json:{message:'Revision verification interrupted'}}),{times:1})
  await confirm.click()
  await expect(editor.getByRole('alert').filter({hasText:'Revision verification interrupted'})).toBeVisible()
 }
 await confirm.click()
 await expect(editor.getByText('Copy saved.',{exact:true})).toBeVisible()
 await expect(confirm).toHaveCount(0)
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 assert.equal(posts.filter(path=>path.endsWith('/files/uploads')).length,1)
 assert.equal(posts.filter(path=>path.endsWith('/pdf/apply-ops/query')).length,1)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,3)
 const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name===rotatedName)
 assert.equal(copy?.id,published.fileId)
 assert.equal(copy.revision,published.revision)
 assert.ok((await workspace.listFiles(f.alice.token,{folderId:pdfFolder.id})).files.some(item=>item.id===copy.id))
 const stored=await PDFDocument.load(await f.files.readFile(f.alice.token,copy.id,copy.revision))
 assert.equal(stored.getPage(0).getRotation().angle,90)
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 await expect(persistence).toHaveAttribute('data-dirty','true')
})

test('native Web PDF saves numbered images to a folder without replacing existing files, including after partial writes',{skip:!directory,timeout:65000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 for(const color of [rgb(1,0,0),rgb(0,0,1)])pdf.addPage([144,72]).drawRectangle({x:0,y:0,width:144,height:72,color})
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'Quarterly.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.addInitScript(()=>{
  const encode=HTMLCanvasElement.prototype.toBlob
  HTMLCanvasElement.prototype.toBlob=function(...args){
   if(window.folderMode==='fail')window.folderEvents.push('encode '+this.width+'x'+this.height)
   return encode.apply(this,args)
  }
  window.showDirectoryPicker=async options=>{
   window.folderEvents=[]
   window.pickDetails=[options.mode,navigator.userActivation.isActive]
   if(window.folderMode==='cancel')throw new DOMException('Cancelled','AbortError')
   const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures',{create:true})
   if(window.folderMode!=='fail')return dir
   return {name:dir.name,async getFileHandle(name,options){
    if(options?.create)window.folderEvents.push('write '+name)
    const file=await dir.getFileHandle(name,options)
    if(!options?.create||name!=='Quarterly (2)-p2.png')return file
    return {async createWritable(){
     const stream=await file.createWritable()
     return {async write(blob){await stream.write(blob);throw Error('Disk full')},abort:()=>stream.abort(),close:()=>stream.close()}
    }}
   }}
  }
 })
 // Keep recognition in progress while exports report their own status.
 await page.route('**/pdf/ocr', () => {})
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.getByRole('button',{name:'Home',exact:true}).click()
 const downloads=[]
 page.on('download',file=>downloads.push(file.suggestedFilename()))
 async function saveFolder(format,mode){
  await page.evaluate(mode=>{window.folderMode=mode},mode)
  await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
  await page.getByRole('button',{name:`Save ${format} images to folder…`,exact:true}).click({timeout:5000})
 }
 const readImage=async name=>Buffer.from(await page.evaluate(async name=>{
  const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
  const file=await (await dir.getFileHandle(name)).getFile()
  return Array.from(new Uint8Array(await file.arrayBuffer()))
 },name))
 await saveFolder('PNG','cancel')
 assert.deepEqual(await page.evaluate(()=>window.pickDetails),['readwrite',true])
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await page.evaluate(async()=>{
  const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures',{create:true})
  const stream=await (await dir.getFileHandle('Quarterly-p2.png',{create:true})).createWritable()
  await stream.write('existing page')
  await stream.close()
 })
 await saveFolder('PNG','fail')
 const exportNotice=page.getByRole('status').filter({hasText:'images to Pictures'})
 const ocrNotice=page.getByRole('status').filter({hasText:'Recognizing scanned pages'})
 await expect(exportNotice).toContainText('Saved 1 / 2 images to Pictures. Quarterly (2)-p2.png: Disk full',{timeout:20000})
 await expect(ocrNotice).toBeVisible()
 const [savedBox,ocrBox]=await Promise.all([exportNotice.boundingBox(),ocrNotice.boundingBox()])
 assert.ok(savedBox.y+savedBox.height<=ocrBox.y || ocrBox.y+ocrBox.height<=savedBox.y,'Both notices must be readable at the same time')
 await exportNotice.getByRole('button',{name:'OK',exact:true}).click()
 await expect(ocrNotice).toBeVisible()
 assert.deepEqual(await page.evaluate(()=>window.folderEvents),['encode 150x300','write Quarterly-p1.png','encode 300x150','write Quarterly (2)-p2.png'])
 const portrait=PNG.sync.read(await readImage('Quarterly-p1.png'))
 assert.deepEqual([portrait.width,portrait.height],[150,300])
 assert.deepEqual([...portrait.data.subarray(0,4)],[255,0,0,255])
 assert.equal((await readImage('Quarterly-p2.png')).toString(),'existing page')
 // The failed attempt may have reserved an empty new entry. Seed it explicitly so the next chosen name is deterministic.
 await page.evaluate(async()=>{
  const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
  await dir.getFileHandle('Quarterly (2)-p2.png',{create:true})
 })
 for(const [label,ext] of [['PNG','png'],['JPEG','jpg']]){
  await saveFolder(label,'save')
  await expect(exportNotice).toContainText('Saved 2 images to Pictures')
  const images=await Promise.all((ext==='png'?['Quarterly (2)-p1.png','Quarterly (3)-p2.png']:['Quarterly-p1.jpg','Quarterly-p2.jpg']).map(readImage))
  if(ext==='png'){
   assert.equal((await readImage('Quarterly-p2.png')).toString(),'existing page')
   assert.deepEqual(await readImage('Quarterly-p1.png'),images[0])
   const blue=PNG.sync.read(images[1])
   assert.deepEqual([blue.width,blue.height],[300,150])
   assert.deepEqual([...blue.data.subarray(0,4)],[0,0,255,255])
  }else{
   const samples=await page.evaluate(async encoded=>Promise.all(encoded.map(async bytes=>{
    const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))]))
    const context=document.createElement('canvas').getContext('2d')
    context.drawImage(bitmap,0,0)
    const sample=[bitmap.width,bitmap.height,...context.getImageData(0,0,1,1).data]
    bitmap.close()
    return sample
   })),images.map(bytes=>bytes.toString('base64')))
   assert.deepEqual(samples.map(s=>s.slice(0,2)),[[150,300],[300,150]])
   assert.ok(samples[0][2]>250&&samples[0][4]<5&&samples[1][2]<5&&samples[1][4]>250)
  }
  await exportNotice.getByRole('button',{name:'OK',exact:true}).click()
 }
 assert.deepEqual(downloads,[])
 const {file:saved}=await f.files.openFile(f.alice.token,file.fileId)
 assert.notEqual(saved.revision,file.revision)
 assert.equal((await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,saved.revision))).getPage(0).getRotation().angle,90)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Web PDF exports A0 pages as PNG and JPG after saving rotations',{skip:!directory,timeout:65000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create()
 pdf.addPage([2384,3370]).drawRectangle({x:0,y:0,width:2384,height:3370,color:rgb(1,0,0)})
 pdf.addPage([240,300]).drawRectangle({x:0,y:0,width:240,height:300,color:rgb(0,0,1)})
 pdf.addPage([3600,4800]).drawRectangle({x:0,y:0,width:3600,height:4800,color:rgb(0,1,0)})
 const original=Buffer.from(await pdf.save())
 const prefix='a'.repeat(199)+'界'.repeat(15)
 const imageStem=prefix+'📈'
 const {file}=await importFile(f,f.alice.token,original,'Poster.pdf')
 const output=await mkdtemp(join(f.directory,'export-'))
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.addInitScript(()=>{window.showDirectoryPicker=undefined})
 await stubHomeHero(page)
 await page.goto(origin+'/#/file/'+file.fileId)
 const editor=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('tab',{name:'Poster.pdf',exact:true}).dblclick()
 const rename=page.locator('.tab-rename-input')
 await rename.fill(imageStem+'xyz')
 await rename.press('Enter')
 await expect(page.getByRole('tab',{name:imageStem+'xyz.pdf',exact:true})).toBeVisible()
 await editor.getByRole('button',{name:'Pages',exact:true}).click()
 await editor.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(editor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await editor.getByRole('button',{name:'Home',exact:true}).click()
 for(const format of ['png','jpg']){
  await editor.getByRole('button',{name:'PDF Converter',exact:true}).click()
  await expect(editor.getByRole('button',{name:'Save PNG images to folder…'})).toHaveCount(0)
  const action=editor.getByRole('button',{name:`Export as ${format.toUpperCase()}`,exact:true})
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:17000}),action.click()])
  assert.equal(download.suggestedFilename(),`${prefix}-${format}.zip`)
  const archivePath=join(output,download.suggestedFilename())
  await download.saveAs(archivePath)
  const zip=await JSZip.loadAsync(await readFile(archivePath))
  const names=[1,2,3].map(number=>`${imageStem}-p${number}.${format}`)
  assert.deepEqual(Object.keys(zip.files),names)
  for(const name of names)await writeFile(join(output,name),await zip.file(name).async('nodebuffer'))
  const [big,small,limited]=await Promise.all(names.map(name=>readFile(join(output,name))))
  if(format==='png'){
   assert.deepEqual([big.readUInt32BE(16),big.readUInt32BE(20)],[7020,4966])
   const blue=PNG.sync.read(small)
   assert.deepEqual([blue.width,blue.height],[500,625])
   assert.deepEqual([...blue.data.subarray(0,4)],[0,0,255,255])
   assert.deepEqual([limited.readUInt32BE(16),limited.readUInt32BE(20)],[6000,8000])
  }else{
   assert.deepEqual([...big.subarray(0,3)],[255,216,255])
   assert.deepEqual([...small.subarray(0,3)],[255,216,255])
   const sizes=await page.evaluate(async encoded=>{
    const results=[]
    for(const data of encoded){
     const image=await createImageBitmap(new Blob([Uint8Array.from(atob(data),char=>char.charCodeAt(0))],{type:'image/jpeg'}))
     results.push([image.width,image.height])
     image.close()
    }
    return results
   },[big,small,limited].map(image=>image.toString('base64')))
   assert.deepEqual(sizes,[[7020,4966],[500,625],[6000,8000]])
  }
 }
 const {file:saved}=await f.files.openFile(f.alice.token,file.fileId)
 assert.notEqual(saved.revision,file.revision)
 assert.equal((await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,saved.revision))).getPage(0).getRotation().angle,90)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Web PDF prints page ranges and parity through the browser dialog',{skip:!directory,timeout:60000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
 const pdf=await PDFDocument.create()
 for(const [width,height,rotation,color] of [[240,300,0,rgb(1,0,0)],[240,300,0,rgb(0,0,1)],[240,360,90,rgb(0,1,0)]]){
  const sheet=pdf.addPage([width,height])
  sheet.setRotation(degrees(rotation))
  sheet.drawRectangle({x:0,y:0,width,height,color})
 }
 const {file}=await importFile(f,f.alice.token,Buffer.from(await pdf.save()),'print-range.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1280,height:720}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.keyboard.press('ControlOrMeta+p')
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 await expect(dialog).toBeVisible()
 await expect(dialog.getByText('Default printer',{exact:true})).toHaveCount(0)
 await dialog.getByRole('combobox',{name:'Print',exact:true}).selectOption('even')
 await page.evaluate(()=>{
  const append=document.body.append
  document.body.append=function(...children){
   for(const frame of children){
    if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
    frame.addEventListener('load',()=>{
     const target=frame.contentWindow
     const browserPrint=target.print.bind(target)
     target.print=()=>{
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=1
      const ctx=canvas.getContext('2d')
      const pages=[...target.document.images].map(image=>{
       ctx.drawImage(image,0,0,1,1)
       return Array.from(ctx.getImageData(0,0,1,1).data)
      })
      window.printedPdf={title:target.document.title,pages,html:frame.srcdoc}
      browserPrint()
     }
    },{capture:true,once:true})
   }
   return append.apply(this,children)
  }
 })
 await dialog.getByRole('button',{name:'Print',exact:true}).click()
 await expect.poll(()=>page.evaluate(()=>window.printedPdf?.pages.length)).toBe(1)
 const {pages:[pixel]}=await page.evaluate(()=>window.printedPdf)
 assert.ok(pixel[0]<10&&pixel[1]<10&&pixel[2]>245,'only the blue second page should print')

 await page.keyboard.press('ControlOrMeta+p')
 await expect(dialog).toBeVisible()
 await dialog.getByRole('radio',{name:'Custom range',exact:true}).check()
 await dialog.getByPlaceholder('e.g. 1,3,5-8').fill('１－３')
 await dialog.getByRole('combobox',{name:'Print',exact:true}).selectOption('odd')
 await dialog.getByRole('button',{name:'Print',exact:true}).click()
 await expect.poll(()=>page.evaluate(()=>window.printedPdf?.pages.length)).toBe(2)
 const {title,html,pages:[first,last]}=await page.evaluate(()=>window.printedPdf)
 assert.equal(title,'print-range')
 assert.ok(first[0]>245&&first[1]<10&&first[2]<10,'first output page should be red')
 assert.ok(last[0]<10&&last[1]>245&&last[2]<10,'second output page should be green')
 const output=await browser.newPage()
 try {
  const printSizes=async(doc,expected)=>{
   await output.setContent(doc)
   const printed=await PDFDocument.load(await output.pdf({preferCSSPageSize:true}))
   assert.equal(printed.getPageCount(),expected.length)
   expected.forEach(([width,height],index)=>{
    const size=printed.getPage(index).getSize()
    assert.ok(Math.abs(size.width-width)<1&&Math.abs(size.height-height)<1,JSON.stringify(size))
   })
  }
  await printSizes(html,[[240,300],[360,240]])
  await page.keyboard.press('ControlOrMeta+p')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button',{name:'Print',exact:true}).click()
  await expect.poll(()=>page.evaluate(()=>window.printedPdf?.pages.length)).toBe(3)
  await printSizes((await page.evaluate(()=>window.printedPdf)).html,[[240,300],[240,300],[360,240]])
 } finally {
  await output.close()
 }
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('native Web PDF prevents a 101st draft page and saves the existing edits',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
 const pdf=await PDFDocument.create()
 for(let i=0;i<99;i++)pdf.addPage([240,300]).drawText('Fixture page '+(i+1))
 const {file}=await importFile(f,f.alice.token,Buffer.from(await pdf.save()),'page-limit.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 const insertBlank=page.getByRole('button',{name:'Insert blank page',exact:true})
 await expect(insertBlank).toBeEnabled()
 await insertBlank.click()
 await expect(insertBlank).toBeDisabled({timeout:1500})
 await expect(insertBlank).toHaveAttribute('data-tip',/100 pages/)
 await page.locator('.pdf-thumb-box').first().click({button:'right'})
 await expect(page.locator('.thumb-menu').getByRole('button',{name:'Insert blank page',exact:true})).toBeDisabled()
 await page.keyboard.press('Escape')
 const [prompt,canClose]=await Promise.all([
  page.waitForEvent('dialog',{timeout:5000}).then(async dialog=>{await dialog.dismiss();return dialog.message()}),
  page.evaluate(()=>window.dyofficeEditorCanClose()),
 ])
 assert.equal(prompt,'Save changes to “page-limit.pdf” before closing? Cancel to keep this tab open.')
 assert.equal(canClose,false)
 await page.keyboard.press('Control+s')
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:40000}).not.toBe(file.revision)
 const stored=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.equal(stored.getPageCount(),100)
 assert.equal(stored.getPage(0).getRotation().angle,90)
})

test('native PDF assistant starts a new chat without losing the draft or pending page rotation',{skip:!directory,timeout:60000},async t=>{
 const origin='http://localhost:4274',f=await fileFixture(t,{origin,buildApp:false})
 const fixture=await PDFDocument.create()
 for(let index=0;index<3;index++)fixture.addPage([240,300]).drawText('Page '+(index+1),{x:20,y:200})
 const original=Buffer.from(await fixture.save())
 const {file}=await importFile(f,f.alice.token,original,'rotation.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4274,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Rotation fixture model'}],defaultId:'mock'}}))
 const calls=[]
 await page.route('**/api/v1/ai/turns',route=>{
  if(isHomeHeroRequest(route.request()))return route.fallback()
  calls.push(route.request().postDataJSON().request)
  const body=calls.length===1
   ? 'event: tool_call\ndata: '+JSON.stringify({id:'native-rotation',name:'apply_ops',input:{ops:[{op:'rotatePages',pages:[2],dir:90}]}})
   : calls.length===2
   ? 'event: tool_call\ndata: '+JSON.stringify({id:'native-read',name:'read_pages',input:{start:2}})
   : 'event: delta\ndata: '+JSON.stringify({text:calls.length===3?'Rotation queued':'## Fresh PDF reply\n\n[第二页](pdfnav://page/2)'})
  return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 const ready=page.locator('html')
 await expect(ready).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=page.locator('.shared-editor-assistant')
 const composer=assistant.getByRole('textbox',{name:'消息'}),newChat=assistant.getByRole('button',{name:'新对话',exact:true})
 await expect(newChat).toHaveCount(0)
 await composer.fill('把第二页顺时针旋转九十度')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 await expect(assistant.getByText('Rotation queued',{exact:true})).toBeVisible({timeout:20000})
 await expect(newChat).toBeVisible()
 const reply=assistant.locator('.ai-msg-assistant')
 await expect(reply).toHaveCount(1)
 const steps=reply.locator('.ai-work-group-summary')
 const body=reply.locator('.ai-work-group-body')
 const details=body.locator('.ai-work-group-body-inner')
 await expect(steps).toHaveText(/2 个步骤/)
 await expect(steps).toHaveAttribute('aria-expanded','false')
 await steps.click()
 await expect(steps).toHaveAttribute('aria-expanded','true')
 const openDuration=await body.evaluate(el=>parseFloat(getComputedStyle(el).transitionDuration))
 await expect(details).toHaveCSS('opacity','1')
 await expect(reply.locator('.ai-step-row').last()).toBeVisible()
 await steps.click()
 await expect(steps).toHaveAttribute('aria-expanded','false')
 const closeDuration=await body.evaluate(el=>parseFloat(getComputedStyle(el).transitionDuration))
 assert.ok(closeDuration>0 && openDuration>closeDuration,'The details close faster than they open')
 await expect(details).toHaveCSS('opacity','0')
 await expect(body).toHaveCSS('height','0px')
 assert.ok(calls[0].tools.some(tool=>tool.name==='apply_ops'))
 assert.ok(!calls[0].tools.some(tool=>tool.name==='rotate_pages'))
 const results=calls[1].messages.filter(message=>message.role==='tool').flatMap(message=>message.results)
 assert.ok(results.some(result=>result.name==='apply_ops'&&!result.isError))
 await composer.fill('仅回复新的 PDF 问题')
 await newChat.click()
 await expect(newChat).toHaveCount(0)
 await expect(composer).toHaveValue('仅回复新的 PDF 问题')
 await expect(composer).toBeFocused()
 await expect(assistant.getByText('Rotation queued',{exact:true})).toHaveCount(0)
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 await expect(assistant.getByText('Fresh PDF reply',{exact:true})).toBeVisible()
 assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/把第二页顺时针旋转九十度|Rotation queued/)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await page.locator('.ribbon-tabs .qa-btn').first().click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const revision=await head()
 const persisted=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,revision))
 assert.deepEqual(persisted.getPages().map(saved=>saved.getRotation().angle),[0,90,0])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 const reopened=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/content?revision='+revision))
 await page.reload()
 await reopened
 await expect(ready).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 await expect(assistant.getByText('Fresh PDF reply',{exact:true})).toBeVisible()
 await assistant.getByRole('link',{name:'第二页',exact:true}).click()
 await expect(page.locator('.pdf-thumb').nth(1)).toHaveClass(/pdf-thumb-active/)
 await newChat.click()
 await expect(assistant.getByText('Fresh PDF reply',{exact:true})).toHaveCount(0)
 await expect(newChat).toHaveCount(0)
 recordVerifiedOfficeEffect('pdf','apply_ops.rotatePages')
})

test('native PDF OCR reads a real scan and saves a searchable layer without changing pixels',{skip:!directory||process.env.DYOFFICE_TEST_PDF_OCR!=='1',timeout:60000},async t=>{
 const origin='http://localhost:4269',f=await fileFixture(t,{origin,buildApp:false})
 const source=await PDFDocument.create()
 const raster=await source.embedPng(await readFile(new URL('../../../../packages/pdf2docx/ocr-helper/fixtures/smoke-en.png',import.meta.url)))
 source.addPage([raster.width,raster.height]).drawImage(raster,{x:0,y:0,width:raster.width,height:raster.height})
 source.addPage([300,200]).drawText('Digital second page',{x:20,y:100})
 const chinese=await source.embedPng(await readFile(new URL('../../../../packages/pdf2docx/ocr-helper/fixtures/smoke-zh.png',import.meta.url)))
 source.addPage([chinese.width,chinese.height]).drawImage(chinese,{x:0,y:0,width:chinese.width,height:chinese.height})
 const largeTitle=await source.embedPng(await readFile(new URL('../../../../packages/pdf2docx/ocr-helper/fixtures/smoke-zh-large.png',import.meta.url)))
 source.addPage([largeTitle.width,largeTitle.height]).drawImage(largeTitle,{x:0,y:0,width:largeTitle.width,height:largeTitle.height})
 const bytes=Buffer.from(await source.save()),{file}=await importFile(f,f.alice.token,bytes,'scan.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  nativePdfDirectory:directory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4269,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage(),results=[]
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'OCR test model'}],defaultId:'mock'}}))
 const calls=[{name:'read_pages',input:{start:1,end:4}},{name:'search_text',input:{query:'OCR Smoke Fixture'}},{name:'search_text',input:{query:'文件识别测试'}}]
 const instruction='Read the four pages and find the scan headings.'
 const isScanTurn=request=>{
  if(request.method()!=='POST'||!request.url().endsWith('/api/v1/ai/turns'))return false
  const payload=request.postDataJSON()?.request
  return payload?.format==='pdf'&&payload.messages?.some(message=>message.role==='user'&&message.text?.startsWith(instruction))
 }
 let turn=0
 await page.route('**/api/v1/ai/turns',route=>{
  if(!isScanTurn(route.request()))return route.fallback()
  if(turn>0)results.push(route.request().postDataJSON().request.messages.at(-1).results?.[0])
  const call=calls[turn++]
  const body=call?'event: tool_call\ndata: '+JSON.stringify({id:'scan-'+turn,...call}):'event: delta\ndata: {"text":"Scanned page read"}'
  return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=page.locator('.shared-editor-assistant')
 const composer=assistant.getByRole('textbox',{name:'消息'})
 await composer.fill(instruction)
 await expect(composer).toHaveValue(instruction)
 await expect(assistant.getByRole('button',{name:'发送',exact:true})).toBeEnabled()
 // The dock and OCR progress can reflow after opening. Use the composer
 // shortcut, then require the PDF turn to reach the mock before waiting on OCR.
 await Promise.all([page.waitForRequest(isScanTurn,{timeout:8000}),composer.press('Enter')])
 await expect(assistant.getByText('Scanned page read',{exact:true})).toBeVisible({timeout:25000})
 assert.deepEqual(results.map(result=>result?.name),calls.map(call=>call.name))
 assert.ok(results.every(result=>result&&!result.isError))
 const recognizedPages=results[0].output.split(/\[Page \d+\]/).slice(1)
 assert.match(recognizedPages[0],/OCR.*OCR Smoke Fixture/s)
 assert.match(recognizedPages[1],/Digital second page/)
 assert.match(recognizedPages[2],/文件识别测试/)
 assert.match(recognizedPages[3],/扫描文件识别测试/)
 assert.match(results[1].output,/Page 1:.*OCR Smoke Fixture/)
 assert.match(results[2].output,/Page 3:.*文件识别测试/)
 assert.match(results[2].output,/Page 4:.*扫描文件识别测试/)
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const save=page.getByRole('button',{name:'保存',exact:true})
 await expect(save).toBeEnabled({timeout:3000})
 await save.click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const savedRevision=await head()
 const saved=await f.files.readFile(f.alice.token,file.fileId,savedRevision)
 const [original,output]=await Promise.all([renderPdfPages(bytes),renderPdfPages(saved)])
 assert.equal(original.pages[0].text.trim(),'')
 assert.match(output.pages[0].text,/OCR\s+Smoke\s+Fixture/)
 assert.equal(output.pages[1].text,original.pages[1].text)
 assert.equal(original.pages[2].text.trim(),'')
 assert.match(output.pages[2].text,/文件识别测试/)
 assert.equal(original.pages[3].text.trim(),'')
 assert.match(output.pages[3].text,/扫描文件识别测试/)
 assert.deepEqual(output.pages.map(p=>p.pixels),original.pages.map(p=>p.pixels))
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect(save).toBeDisabled()
 await page.getByRole('button',{name:'搜索',exact:true}).click()
 await page.getByPlaceholder('搜索',{exact:true}).fill('文件识别测试')
 await expect(page.locator('.pdf-search-count')).toHaveText(/\/\s*2$/)
 await page.getByRole('button',{name:'PDF 转换',exact:true}).click()
 const [exported]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.getByRole('button',{name:'PDF 转 Excel',exact:true}).click()])
 assert.equal(exported.suggestedFilename(),'scan.xlsx')
 const workbook=await JSZip.loadAsync(await readFile(await exported.path()))
 const styles=await workbook.file('xl/styles.xml').async('string')
 const fonts=styles.match(/<fonts\b[^>]*>[\s\S]*?<\/fonts>/)[0]
 assert.doesNotMatch(fonts,/<color\b[^>]*rgb="(?:FF)?FFFFFF"/i)
 for(const [pageNumber,text] of [[1,'OCR Smoke Fixture'],[2,'Digital second page'],[3,'文件识别测试'],[4,'扫描文件识别测试']]){
  const sheet=await workbook.file('xl/worksheets/sheet'+pageNumber+'.xml').async('string')
  assert.ok(sheet.replace(/<[^>]+>/g,'').replace(/\s/g,'').includes(text.replace(/\s/g,'')),'Page '+pageNumber+' '+sheet)
 }
 assert.equal(await head(),savedRevision)
})

test('native PDF recognizes a colorful scan within the OCR upload limit',{skip:!directory||process.env.DYOFFICE_TEST_PDF_OCR!=='1',timeout:90000},async t=>{
 const origin='http://localhost:4269',f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const seed=await PDFDocument.create(),sheet=seed.addPage([2048,2048])
 // A photographic background is much less compressible than a typical text-only scan.
 const photo=new PNG({width:2048,height:1800})
 let state=1
 for(let i=0;i<photo.data.length;i+=4){
  state=(Math.imul(1664525,state)+1013904223)>>>0
  photo.data[i]=state>>>24;photo.data[i+1]=state>>>16;photo.data[i+2]=state>>>8;photo.data[i+3]=255
 }
 const background=await seed.embedPng(PNG.sync.write(photo))
 sheet.drawImage(background,{x:0,y:0,width:2048,height:1800})
 const title=await seed.embedPng(await readFile(new URL('../../../../packages/pdf2docx/ocr-helper/fixtures/smoke-en.png',import.meta.url)))
 sheet.drawImage(title,{x:0,y:2048-title.height,width:title.width,height:title.height})
 const original=Buffer.from(await seed.save())
 const {file}=await importFile(f,f.alice.token,original,'color-scan.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4269,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 const recognized=page.waitForResponse(r=>r.url().endsWith('/pdf/ocr'),{timeout:30000})
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 const response=await recognized
 assert.equal(response.status(),200)
 const {lines}=await response.json()
 assert.match(lines.map(line=>line.text).join(' '),/quick brown fox/i)
 const save=page.getByRole('button',{name:'Save',exact:true})
 await expect(save).toBeEnabled()
 await save.click()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:20000}).not.toBe(file.revision)
 const saved=await f.files.readFile(f.alice.token,file.fileId,await head())
 const before=await renderPdfPages(original),after=await renderPdfPages(saved)
 assert.match(after.pages[0].text,/quick\s+brown\s+fox/i)
 assert.equal(after.pages[0].pixels,before.pages[0].pixels)
})

test('native PDF form marks and editable static fills follow an unsaved reorder',{skip:!directory,timeout:90000},async t=>{
 const origin='http://localhost:4251',f=await fileFixture(t,{origin,buildApp:false})
 const seed=await PDFDocument.create(),form=seed.getForm()
 for(const name of ['OriginalFirst','OriginalSecond']){
  const original=seed.addPage([300,240])
  original.drawText(name,{x:24,y:160})
  form.createCheckBox(name).addToPage(original,{x:40,y:140,width:16,height:16})
 }
 const bytes=Buffer.from(await seed.save())
 const {file}=await importFile(f,f.alice.token,bytes,'reorder-form.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  nativePdfDirectory:directory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4251,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:960,height:2400}})
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 const calls=[
  ['goto_page',{page:1}],
  ['goto_page',{page:2}],
  ['apply_ops',{ops:[{op:'setPageOrder',order:[2,1]}]}],
  ['add_form_mark',{page:1,kind:'check',x:40,y:84}],
  ['add_form_mark',{page:2,kind:'cross',x:205,y:155}],
 ]
 let modelTurns=0
 const results=[],mockTurns=[]
 await page.route('**/api/v1/ai/turns',route=>{
  if(isHomeHeroRequest(route.request()))return route.fallback()
  const callIndex=Math.floor(modelTurns/2)
  const works=modelTurns++%2===0
  const last=route.request().postDataJSON().request.messages.at(-1)
  mockTurns.push({phase:works?'tool':'continuation',step:callIndex,resultCount:Array.isArray(last?.results)?last.results.length:0})
  if(!works)results.push(last.results[0])
  const body=works?'event: tool_call\ndata: '+JSON.stringify({id:'form-'+callIndex,name:calls[callIndex][0],input:calls[callIndex][1]})
   :'event: delta\ndata: '+JSON.stringify({text:'Form step '+callIndex})
  return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const scroller=page.locator('.pdf-scroll')
 await expect.poll(()=>scroller.evaluate(el=>el.scrollHeight-el.clientHeight)).toBe(0)
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=page.locator('.shared-editor-assistant')
 for(const step of calls.keys()){
  await submitPdfAssistantPrompt(page,assistant,'Apply form step '+step)
  await expectPdfMockReply(t,assistant,'Form step '+step,()=>mockTurns)
  if(step<2)await expect(page.locator('.pdf-thumb').nth(step)).toHaveClass(/pdf-thumb-active/)
 }
 for(const result of results)assert.ok(!result.isError,result.output)
 assert.equal(results[1].name,'goto_page')
 assert.match(results[1].output,/Navigated to page 2/)
 recordVerifiedOfficeEffect('pdf','goto_page')
 assert.match(results[3].output,/OriginalSecond/)
 assert.match(results[4].output,/Placed a cross/)
 const fillTab=page.getByRole('button',{name:'填写表单',exact:true})
 const fillText=page.getByPlaceholder('输入要放置的文字',{exact:true})
 const confirmFill=page.locator('.pdf-modal').getByRole('button',{name:'确定',exact:true})
 const targetPage=page.locator('.pdf-page[data-page="1"]')
 await fillTab.click()
 await page.getByRole('button',{name:'添加文字',exact:true}).click()
 await fillText.fill('Editable on reopen')
 await confirmFill.click()
 await targetPage.click({position:{x:150,y:140}})
 await expect(targetPage.locator('.pdf-imgedit-img')).toBeVisible()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await page.getByRole('button',{name:'保存',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const revision=await head()
 const saved=await f.files.readFile(f.alice.token,file.fileId,revision)
 const output=await PDFDocument.load(saved),result=output.getForm()
 assert.equal(result.getCheckBox('OriginalFirst').isChecked(),false)
 assert.equal(result.getCheckBox('OriginalSecond').isChecked(),true)
 const fills=doc=>JSON.parse(doc.catalog.lookup(PDFName.of('GenOfficeStaticFormFills')).decodeText())
 const [cross,firstFill]=fills(output)
 assert.equal(cross.kind,'cross')
 assert.equal(cross.pageIndex,1)
 assert.equal(firstFill.pageIndex,0)
 assert.equal(firstFill.text,'Editable on reopen')
 const leaves=await readPdfLeafObjects(saved)
 assert.deepEqual(leaves.filter(item=>/^Original(First|Second)$/.test(item.text??'')).map(item=>[item.page,item.text]),[
  [0,'OriginalSecond'],[1,'OriginalFirst'],
 ])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
 const reopened=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/content?revision='+revision))
 await page.reload()
 await reopened
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await fillTab.click()
 await page.locator('.pdf-page[data-page="0"] .pdf-imgedit-hit').click({timeout:10000})
 await page.locator('.pdf-del-popup').getByRole('button',{name:'编辑文字',exact:true}).click()
 await expect(fillText).toHaveValue('Editable on reopen')
 await fillText.fill('Edited after reopening')
 await confirmFill.click()
 await page.getByRole('button',{name:'保存',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(revision)
 const edited=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.deepEqual(fills(edited),[cross,{...firstFill,text:'Edited after reopening'}])
 recordVerifiedOfficeEffect('pdf','apply_ops.setPageOrder')
 recordVerifiedOfficeEffect('pdf','add_form_mark')
})

test('native Web PDF sends the desktop ribbon and selected-text assistant prompts',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((request,response)=>app.routing(request,response))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',showAssistant:false,autoSave:false})
 const pdf=await PDFDocument.create()
 pdf.addPage([400,400]).drawText('Selected text for the assistant',{x:40,y:320})
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'Quick actions.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,
  csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 const requests=[]
 let attachmentResult
 let release
 const hold=new Promise(resolve=>{release=resolve})
 await page.route('**/api/v1/ai/turns',async route=>{
  const {messages}=route.request().postDataJSON().request
  if(messages.at(-1)?.role==='tool'&&requests.length===2){
   attachmentResult=messages.at(-1)
   return route.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: {"text":"Quick action reply 2"}\n\nevent: done\ndata: {}\n\n'})
  }
  const message=messages.findLast(item=>item.role==='user').text
  const n=requests.push(message)
  if(n===2)return route.fulfill({contentType:'text/event-stream',body:'event: tool_call\ndata: '+JSON.stringify({id:'read-queued',name:'read_attachment',input:{index:1}})+'\n\nevent: done\ndata: {}\n\n'})
  if(n===9)return route.fulfill({contentType:'text/event-stream',body:'event: error\ndata: {"message":"Temporary failure"}\n\nevent: done\ndata: {}\n\n'})
  if(n===1)await hold
  await route.fulfill({contentType:'text/event-stream',body:`event: delta\ndata: {"text":"Quick action reply ${n}"}\n\nevent: done\ndata: {}\n\n`})
 })
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const action=name=>page.getByRole('button',{name,exact:true})
 const assistant=page.locator('.shared-editor-assistant'),composer=assistant.getByRole('textbox',{name:'Message'})
 const reply=n=>expect(assistant.getByText(`Quick action reply ${n}`,{exact:true})).toBeVisible()
 await action('Annotate').click()
 await action('AI Review Summary').click()
 try{
  await expect.poll(()=>requests.length).toBe(1)
  assert.match(requests[0],/summarize the review feedback page by page/)
  await composer.fill('Keep this draft.')
  await action('Home').click()
  await action('AI Key Points').click()
  await expect(composer).toHaveValue('Keep this draft.\n\nPlease extract the key points of this document as a list.')
  assert.equal(requests.length,1)
  await composer.evaluate(input=>{
   const transfer=new DataTransfer()
   transfer.items.add(new File([],'blank.md',{type:'text/markdown'}))
   transfer.items.add(new File(['Queued attachment evidence'],'queued.txt',{type:'text/plain'}))
   input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))
  })
  await expect(assistant.getByRole('button',{name:'Remove attachment blank.md'})).toBeVisible()
  await composer.press('Enter')
  await expect(composer).toHaveValue('')
  await composer.fill('Draft while the attachment waits')
 }finally{release()}
 await reply(1)
 await reply(2)
 assert.match(requests[1],/Keep this draft\..*extract the key points/s)
 assert.match(requests[1],/0 \| blank\.md/)
 assert.match(JSON.stringify(attachmentResult),/Queued attachment evidence/)
 await expect(composer).toHaveValue('Draft while the attachment waits')
 await composer.fill('')
 for(const [tab,button,prompt] of [
  [null,'AI Summarize',/summarize the main content/],
  ['Annotate','AI Process Notes',/work through the notes/],
  ['Fill Form','AI Fill Form',/identify the form fields/],
 ]){
  if(tab)await action(tab).click()
  const next=requests.length+1
  await action(button).click()
  await reply(next)
  assert.match(requests.at(-1),prompt)
 }
 // PDF.js can replace an entire text layer during open/zoom. Query the
 // attached node in the same browser task that constructs the selection.
 const selectText=async (length=null,moveFocus=false)=>expect.poll(()=>page.evaluate(({length,moveFocus})=>{
  const element=[...document.querySelectorAll('.textLayer span')].find(el=>el.textContent==='Selected text for the assistant'&&el.getBoundingClientRect().width>0)
  const node=element?.firstChild, selection=window.getSelection()
  if(!node||!selection||!element.isConnected)return false
  const range=document.createRange()
  if(length===null)range.selectNodeContents(element)
  else{range.setStart(node,0);range.setEnd(node,length)}
  selection.removeAllRanges();selection.addRange(range)
  if(selection.isCollapsed||!element.isConnected||range.getBoundingClientRect().width<=0)return false
  element.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))
  if(moveFocus){document.querySelector('.shared-editor-assistant textarea')?.focus();selection.removeAllRanges()}
  return true
 },{length,moveFocus})).toBe(true)
 await selectText()
 await page.locator('.pdf-sel-ask').click()
 const ask=page.locator('.ai-ask-pop').getByRole('textbox')
 await ask.fill('Explain the selected text.')
 await ask.press('Enter')
 await reply(6)
 assert.match(requests.at(-1),/Explain the selected text/)
 assert.match(requests.at(-1),/selected the following text.*Selected text for the assistant/s)
 assert.equal(requests.length,6)
 async function reopen(){
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
  if(!await assistant.isVisible())await action('Open AI assistant').click()
 }
 await reopen()
 const restoredAttachment=assistant.locator('.ai-msg-user').filter({hasText:'Keep this draft.'}).locator('.ai-attachment-card[title="blank.md"]')
 await expect(restoredAttachment).toHaveAttribute('title','blank.md')
 await expect(restoredAttachment.locator('.ai-attachment-card-size')).toHaveText('0.00 KB')
 await assistant.getByRole('button',{name:'New chat',exact:true}).click()
 await selectText()
 const scope=assistant.getByRole('button',{name:'Selected on page 1: 5 words',exact:true})
 await scope.click({timeout:5000})
 await expect(scope).toHaveAttribute('aria-expanded','true')
 await expect(assistant.locator('.ai-scope-preview')).toHaveText('Selected text for the assistant')
 await assistant.getByRole('button',{name:'Key points',exact:true}).click({timeout:5000})
 await reply(7)
 assert.match(requests[6],/key points.*currently selected text/s)
 assert.match(requests[6],/selected the following text.*Selected text for the assistant/s)
 await assistant.getByRole('button',{name:'Clear the selection scope',exact:true}).click()
 await expect(scope).toHaveCount(0)
 const sent=assistant.locator('.ai-msg-user').filter({hasText:'Please extract the key points of the currently selected text as a list.'})
 await expect(sent.locator('.ai-msg-scope-label')).toHaveText('Selected on page 1: 5 words')
 await expect(sent.locator('.ai-msg-scope-text')).toHaveText('Selected text for the assistant')
 await reopen()
 await expect(sent.locator('.ai-msg-scope-text')).toHaveText('Selected text for the assistant')
 await expect(sent.locator('.ai-msg-scope-label')).toHaveText('Selected on page 1: 5 words')
 await assistant.getByRole('button',{name:'New chat',exact:true}).click()
 await composer.fill('Draft for later')
 await assistant.getByRole('button',{name:'Summarize',exact:true}).click()
 await reply(8)
 assert.match(requests[7],/summarize the main content of this document/)
 assert.doesNotMatch(requests[7],/selected the following text|Draft for later/)
 await expect(composer).toHaveValue('Draft for later')
 await expect(assistant.locator('.ai-msg-user .ai-msg-scope')).toHaveCount(0)
 await reopen()
 await reply(8)
 await expect(sent).toHaveCount(0)
 await expect(restoredAttachment).toHaveCount(0)
 await expect(assistant.locator('.ai-msg-user').filter({hasText:'Please summarize the main content of this document.'}).locator('.ai-msg-scope')).toHaveCount(0)
 assert.equal(requests.length,8)
 await selectText(13,true)
 await expect(assistant.locator('.ai-scope-label').first()).toContainText('2 words')
 await composer.fill('Explain this passage again.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 const retry=assistant.getByRole('button',{name:'Retry',exact:true})
 const failedQuestion=assistant.locator('.ai-msg-user').filter({hasText:'Explain this passage again.'})
 await expect(failedQuestion.getByRole('alert')).toHaveText('Temporary failure')
 assert.match(requests[8],/selected the following text on visible page 1:\n"""\nSelected text\n"""/)
 await expect(failedQuestion.locator('.ai-msg-scope-text')).toHaveText('Selected text')
 await expect(retry).toBeVisible()
 await selectText(8)
 await expect.poll(()=>page.evaluate(()=>window.getSelection()?.toString())).toBe('Selected')
 await composer.fill('Separate pending question')
 await retry.click({timeout:5000})
 await reply(10)
 await expect(failedQuestion.getByRole('alert')).toHaveCount(0)
 await expect(composer).toHaveValue('Separate pending question')
 assert.match(requests[9],/Explain this passage again/)
 assert.doesNotMatch(requests[9],/Separate pending question/)
 assert.match(requests[9],/selected the following text on visible page 1:\n"""\nSelected text\n"""/)
 await expect(assistant.locator('.ai-msg-user').last().locator('.ai-msg-scope-text')).toHaveText('Selected text')

 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native PDF model receives visible page and selection context, and cites navigable pages',{skip:!directory,timeout:60000},async t=>{
 const origin='http://localhost:4268',f=await fileFixture(t,{origin,buildApp:false})
 const source=await PDFDocument.create()
 source.addPage([300,400]).drawText('First unselected page',{x:40,y:320})
 source.addPage([300,400]).drawText('Selected source passage',{x:40,y:320})
 const {file}=await importFile(f,f.alice.token,Buffer.from(await source.save()),'selection.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  nativePdfDirectory:directory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4268,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 const fontPath='/native-pdf/assets/pdfjs/standard_fonts/LiberationSans-Regular.ttf'
 assert.equal((await page.request.get(origin+fontPath)).status(),401)
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 const requests=[]
 await page.route('**/api/v1/ai/turns',route=>{
  if(isHomeHeroRequest(route.request()))return route.fallback()
  const request=route.request().postDataJSON().request
  requests.push(request)
  const body=requests.length===1?'event: tool_call\ndata: '+JSON.stringify({id:'page-order',name:'apply_ops',input:{ops:[{op:'setPageOrder',order:[2,1]}]}})
   :'event: delta\ndata: '+JSON.stringify({text:'Model reply '+requests.length+(requests.length===3?'\n\nSee [p.2](pdfnav://page/2), [out of range](pdfnav://page/3), [invalid](pdfnav://other/1).':'')})
  return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 assert.equal((await page.request.get(origin+'/pdfjs/standard_fonts/LiberationSans-Regular.ttf')).status(),404)
 const font=await page.request.get(origin+fontPath)
 assert.equal(font.status(),200)
 assert.match(font.headers()['content-type'],/font\/ttf/)
 assert.ok((await font.body()).length>1000)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=page.locator('.shared-editor-assistant')
 const send=async(instruction,reply)=>{
  await submitPdfAssistantPrompt(page,assistant,instruction)
  await expectPdfMockReply(t,assistant,'Model reply '+reply,()=>requests.map(({messages})=>{
   const last=messages.at(-1)
   return {phase:last?.role==='tool'?'continuation':'prompt',resultCount:Array.isArray(last?.results)?last.results.length:0}
  }))
  return requests.at(-1).messages.findLast(message=>message.role==='user').text
 }
 await send('Reverse the two pages',2)
 await expect(page.locator('.pdf-page').first()).toHaveAttribute('data-page','1')
 await page.locator('.pdf-thumb').first().click()
 const text=page.locator('.pdf-page').first().locator('.textLayer span').getByText('Selected source passage',{exact:true})
 await expect(text).toBeVisible()
 await text.evaluate(element=>{
  const selection=window.getSelection(),range=document.createRange()
  range.selectNodeContents(element)
  selection.removeAllRanges()
  selection.addRange(range)
  element.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))
 })
 await expect(page.locator('.pdf-sel-popup')).toBeVisible()
 await expect(assistant.getByRole('button',{name:/第\s*1\s*页.*3/})).toBeVisible()
 const scoped=await send('Explain this passage. [User link](pdfnav://page/2)',3)
 assert.match(scoped,/viewing visible page 1/)
 assert.match(scoped,/selected the following text on visible page 1:.*Selected source passage/s)
 assert.doesNotMatch(scoped,/First unselected page/)
 assert.match(requests[2].system,/\[p\.N\]\(pdfnav:\/\/page\/N\)/)
 await expect(assistant.getByRole('link',{name:'User link'})).toHaveCount(0)
 await expect(assistant.getByRole('link',{name:'out of range'})).toHaveCount(0)
 await expect(assistant.getByRole('link',{name:'invalid'})).toHaveCount(0)
 await assistant.getByRole('link',{name:'p.2',exact:true}).click()
 await expect(page.locator('.pdf-thumb').nth(1)).toHaveClass(/pdf-thumb-active/)
 await page.locator('.pdf-page').nth(1).click({position:{x:15,y:15}})
 await expect(page.locator('.pdf-sel-popup')).toHaveCount(0)
 const unscoped=await send('Which page am I viewing now?',4)
 assert.match(unscoped,/viewing visible page 2/)
 assert.doesNotMatch(unscoped,/Selected source passage/)
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('native PDF renders a JPEG 2000 image with the packaged decoder',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((request,response)=>app.routing(request,response))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{theme:'light'})
 const source=await PDFDocument.create(),sheet=source.addPage([240,240])
 // Lossless 16 × 16 OpenJPEG codestream with blue and gold halves.
 const jpeg2000=Buffer.from(
  '/0//UQAvAAAAAAAQAAAAEAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEBAgQEAAH/XAAKQEBISFBISFD/ZAAlAAFDcmVhdGVkIGJ5IE9wZW5KUEVHIHZlcnNpb24gMi40LjD/'+
  'kAAKAAAAAACBAAH/k8fUFCIT9xKfOitokxffgJAX1YCE2D696zRjQrhOasJztYffgIgRT4oXYm5kgRUHeIWg0ARmf8HzhgAXLKiIKD/PwCQX2JaJCi2LiB/H2hAAFyvIPOhBScnB84QAIW4NJ8/AICIaDsVNOP8fx9oIACFuDNH/2Q==','base64')
 const image=PDFRawStream.of(source.context.obj({Type:'XObject',Subtype:'Image',Width:16,Height:16,ColorSpace:'DeviceRGB',BitsPerComponent:8,Filter:'JPXDecode',Length:jpeg2000.length}),jpeg2000)
 const key=PDFName.of('ImageFixture')
 sheet.node.setXObject(key,source.context.register(image))
 sheet.pushOperators(pushGraphicsState(),concatTransformationMatrix(128,0,0,128,32,48),drawObject(key),popGraphicsState())
 const {file}=await importFile(f,f.alice.token,Buffer.from(await source.save()),'jpeg2000.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  nativePdfDirectory:directory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const canvas=page.locator('.pdf-page[data-page="0"] canvas').first()
 await expect(canvas).toBeVisible()
 const colors=await canvas.evaluate(node=>[64,128].map(x=>
  Array.from(node.getContext('2d').getImageData(Math.floor(node.width*x/240),Math.floor(node.height*128/240),1,1).data)))
 assert.deepEqual(colors,[[0,128,255,255],[255,192,0,255]])
})

for(const rotated of [false,true])test(`native PDF saves and reopens an assistant mark with identical page colors in both UI themes (${rotated?'rotated crop':'ordinary page'})`,{skip:!directory,timeout:180000},async t=>{
 const source=await PDFDocument.create(),sheet=source.addPage([300,240])
 if(rotated){
  sheet.setCropBox(10,20,270,200)
  sheet.setRotation(degrees(90))
  sheet.node.set(PDFName.of('UserUnit'),source.context.obj(2))
 }
 sheet.drawRectangle({x:40,y:140,width:16,height:16,borderWidth:1,borderColor:rgb(0,0,0)})
 sheet.drawText('Consent',{x:64,y:141,size:12})
 source.addPage([300,240]).drawRectangle({x:24,y:30,width:180,height:120,color:rgb(0.15,0.45,0.85)})
 const original=Buffer.from(await source.save())
 const pixels=[]
 for(const theme of ['light','dark']){
  await t.test(theme,async t=>{pixels.push(await savePdfMarkWithTheme(t,theme,original,rotated))})
 }
 assert.equal(pixels.length,2)
 assert.deepEqual(pixels[0],pixels[1])
})

async function savePdfMarkWithTheme(t,theme,original,rotated){
 const origin='http://localhost:4267',f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{theme})
 const {file}=await importFile(f,f.alice.token,original,'printed-check.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  nativePdfDirectory:directory,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4267,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Office test model'}],defaultId:'mock'}}))
 let turn=0,result,commits=0
 page.on('request',request=>{
  if(request.method()==='POST'&&new URL(request.url()).pathname===`/api/v1/files/${file.fileId}/commits`)commits++
 })
 await page.route('**/api/v1/ai/turns',route=>{
  if(isHomeHeroRequest(route.request()))return route.fallback()
  const call=turn++===0
  if(!call)result=route.request().postDataJSON().request.messages.at(-1).results[0]
  const body=call?'event: tool_call\ndata: '+JSON.stringify({id:'printed-check',name:'add_form_mark',input:{page:1,kind:'check',...(rotated?{x:250,y:70}:{x:40,y:84})}})
   :'event: delta\ndata: '+JSON.stringify({text:'Printed mark queued'})
  return route.fulfill({contentType:'text/event-stream',body:body+'\n\nevent: done\ndata: {}\n\n'})
 })
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect(page.locator('html')).toHaveAttribute('data-theme',theme)
 await page.getByRole('button',{name:'AI 助手',exact:true}).click()
 const assistant=page.locator('.shared-editor-assistant')
 try{
  await submitPdfAssistantPrompt(page,assistant,'Check the printed Consent box.')
  await expect(assistant.getByText('Printed mark queued',{exact:true})).toBeVisible({timeout:15000})
 }catch(error){
  t.diagnostic(JSON.stringify({theme,turns:turn,toolResult:result?.summary??null,toolError:result?.isError??null,
   assistantText:(await assistant.innerText({timeout:2000}).catch(()=>'' )).slice(-800)}))
  throw error
 }
 assert.ok(!result.isError,result.output)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 assert.equal(commits,0)
 if(theme==='light')await page.keyboard.press('Control+s')
 else await page.getByRole('button',{name:'保存',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveText('已保存',{timeout:15000})
 const revision=await head()
 assert.notEqual(revision,file.revision)
 assert.equal(commits,1)
 const bytes=await f.files.readFile(f.alice.token,file.fileId,revision)
 await page.getByRole('button',{name:'文件',exact:true}).click()
 const [download]=await Promise.all([
  page.waitForEvent('download'),
  page.getByRole('link',{name:'下载已保存版本',exact:true}).click(),
 ])
 const downloadedBytes=await readFile(await download.path())
 assert.deepEqual(downloadedBytes,bytes)
 const leaves=await readPdfLeafObjects(downloadedBytes)
 assert.deepEqual(leaves.filter(item=>item.type===3).map(item=>[item.page,...item.bounds]),[[0,40,140,56,156]])
 assert.ok(leaves.some(item=>item.text==='Consent'))
 const before=await renderPdfPages(original),after=await renderPdfPages(downloadedBytes)
 assert.notEqual(after.pages[0].pixels,before.pages[0].pixels)
 assert.equal(after.pages[1].pixels,before.pages[1].pixels)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'编辑',exact:true}).click()
 await page.getByRole('button',{name:'编辑图片',exact:true}).click()
 const mark=page.locator('.pdf-imgedit-hit')
 await expect(mark).toHaveCount(1)
 await mark.click()
 await expect(mark).toHaveClass(/pdf-imgedit-selected/)
 assert.equal(await head(),revision)
 assert.equal(commits,1)
 return after.pages.map(page=>page.pixels)
}

test('GenOffice PDF assistant and ribbon edits preview and save, including recovery from lost receipts'+(liveImageConfig?' with real model image editing':''),{skip:!directory,timeout:liveImageConfig?210000:180000},async t=>{
 const origin='http://localhost:4239',f=await fileFixture(t,{origin,buildApp:false})
 const doc=await PDFDocument.create()
 doc.addPage([300,240]).drawText('Native first page',{x:24,y:144,color:rgb(0,.2,.6)})
 const pattern=new PNG({width:16,height:16})
 for(let i=0;i<256;i++)pattern.data.set(i%16<8?[255,0,0,255]:[0,0,255,255],i*4)
 const stripes=await doc.embedPng(PNG.sync.write(pattern))
 doc.getPage(0).drawImage(stripes,{x:180,y:148,width:48,height:48})
 const cutoutPattern=new PNG({width:16,height:16})
 for(let y=0;y<16;y++)for(let x=0;x<16;x++){
  cutoutPattern.data.set(x>=4&&x<12&&y>=4&&y<12?[0,128,0,255]:[255,255,255,255],(y*16+x)*4)
 }
 doc.getPage(0).drawRectangle({x:244,y:148,width:40,height:40,color:rgb(1,0,0)})
 doc.getPage(0).drawImage(await doc.embedPng(PNG.sync.write(cutoutPattern)),{x:244,y:148,width:40,height:40})
 doc.addPage([300,240]).drawText('Native second page',{x:24,y:144})
 doc.getPage(0).drawText('Original paragraph starts here.',{x:24,y:72,size:12})
 doc.getPage(0).drawText('Original paragraph ends here.',{x:24,y:58,size:12})
 doc.getPage(1).drawText('Native second page',{x:24,y:76})
 doc.getPage(1).drawText('fixture@example.com',{x:24,y:110,size:12})
 const notePage=doc.getPage(1)
 const outlines=doc.context.register(doc.context.obj({Type:'Outlines',Count:1}))
 const bookmark=doc.context.register(doc.context.obj({Title:PDFString.of('Review bookmark'),Parent:outlines,Dest:[notePage.ref,'Fit']}))
 const outlineRoot=doc.context.lookup(outlines)
 outlineRoot.set(PDFName.of('First'),bookmark)
 outlineRoot.set(PDFName.of('Last'),bookmark)
 doc.catalog.set(PDFName.of('Outlines'),outlines)
 const field=doc.getForm().createTextField('ReviewStatus')
 field.setText('Pending')
 field.addToPage(notePage,{x:24,y:22,width:120,height:18})
 const savedNote=doc.context.register(doc.context.obj({Type:'Annot',Subtype:'Text',Rect:[230,184,248,202],P:notePage.ref,Contents:PDFString.of('Saved browser note'),T:PDFString.of('Reviewer'),F:4}))
 notePage.node.addAnnot(savedNote)
 const noteId='S'+savedNote.objectNumber
 const original=Buffer.from(await doc.save())
 const {file}=await importFile(f,f.alice.token,original,'native-ribbon.pdf')
 const keyring={activeKeyId:'pdf-test',keys:{'pdf-test':new Uint8Array(32).fill(29)}}
 const modelSettings=createGlobalConfigService({transactions:f.transactions,keyring})
 const configured=await modelSettings.saveGlobalConfig(f.adminSigned.token,0,{upserts:[{id:'fixture',kind:'chat',providerId:'openai',label:'Fixture',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',apiKey:'fixture-key',enabled:true}],defaults:{chat:'fixture'}})
 const shell=process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,localShellDirectory:shell??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),globalConfigKeyring:keyring,providerGateway:{mode:'shared'},codingHarnesses:false})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4239,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1360,height:900}}),errors=[]
 page.on('pageerror',error=>errors.push(error.stack??error.message))
 const url=origin+'/native-pdf/?fileId='+file.fileId
 assert.equal((await page.request.get(url)).status(),401)
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 if(shell){
  assert.equal((await page.request.get(origin+'/pdf.html')).status(),404)
  await page.goto(origin+'/?entry=pdf-test#/file/'+file.fileId)
  const frame=page.locator('iframe.workspace-document-frame')
  await expect(frame).toHaveAttribute('src','/native-pdf/?fileId='+file.fileId)
  const pdf=frame.contentFrame()
  await expect(pdf.locator('html')).toHaveAttribute('data-document-loading','ready')
  await pdf.getByRole('button',{name:'页面',exact:true}).click()
  await pdf.getByRole('button',{name:'向右旋转',exact:true}).click()
  const dialog=page.waitForEvent('dialog').then(async dialog=>{assert.match(dialog.message(),/未保存修改/);await dialog.dismiss()})
  assert.equal(await pdf.locator('html').evaluate(()=>window.dyofficeEditorCanClose()),false)
  await dialog
  await expect(pdf.getByRole('button',{name:'保存',exact:true})).toBeEnabled()
  await pdf.getByRole('button',{name:/^撤销/}).click()
  assert.equal(await pdf.locator('html').evaluate(()=>window.dyofficeEditorCanClose()),true)
 }
 const response=await page.goto(url)
 assert.equal(response.status(),200)
 await expect(page.locator('.ribbon-tab').first()).toBeVisible({timeout:30000})
 const fileTab=page.getByRole('button',{name:'文件',exact:true})
 await expect(fileTab).toHaveClass(/ribbon-tab-file/)
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')
 await fileTab.click()
 await expect(page.locator('.file-menu').getByRole('link',{name:'下载已保存版本'})).toHaveAttribute('href',/\/content\?revision=/)
 await page.keyboard.press('Escape')
 await expect(page.locator('.file-menu')).toHaveCount(0)
 await expect(fileTab).toBeFocused()
 await expect(page.locator('.pdf-thumb')).toHaveCount(2)
 await expect(page.getByText('Native first page',{exact:true}).first()).toBeAttached()
 await page.getByRole('button',{name:'编辑文字',exact:true}).click()
 const textCheck=page.waitForResponse(response=>response.url().endsWith('/text-edits/query'),{timeout:8000})
 await Promise.all([
  textCheck,
  page.locator('.textLayer span').filter({hasText:/^Native first page$/}).first().click({modifiers:['Alt']}),
 ])
 const checked=await textCheck
 assert.equal(checked.status(),200)
 const validation=await checked.json()
 assert.equal(validation.revision,file.revision)
 assert.equal(validation.edits[0].reason,null)
 assert.equal(validation.edits[0].bounds.length,4)
 assert.deepEqual(validation.edits[0].baseColor,[0,51,153])
 const manualDraft=page.locator('.pdf-textedit-input')
 await expect(manualDraft).toHaveCSS('color','rgb(0, 51, 153)')
 await manualDraft.fill('Manual updated page')
 const draftCheck=page.waitForResponse(response=>response.url().endsWith('/text-edits/query'))
 await Promise.all([draftCheck,manualDraft.press('Control+Enter')])
 assert.equal((await (await draftCheck).json()).edits[0].reason,null)
 await page.getByRole('button',{name:'编辑文字',exact:true}).click()
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await page.getByRole('button',{name:'编辑',exact:true}).click()
 const editImages=page.getByRole('button',{name:'编辑图片',exact:true})
 await editImages.click()
 await page.locator('.pdf-imgedit-hit').first().click({timeout:8000})
 await page.getByRole('button',{name:'水平翻转',exact:true}).click()
 const pixel=async(x=190,y=60,selector='.pdf-page')=>page.locator(selector).first().screenshot().then(buffer=>{
  const image=PNG.sync.read(buffer),i=(Math.floor(y/240*image.height)*image.width+Math.floor(x/300*image.width))*4
  return [...image.data.subarray(i,i+3)]
 })
 await expect.poll(pixel,{timeout:15000}).toEqual([0,0,255])
 // The text draft stays on this page, so undo must remove the already rendered image-erasure patch.
 await expect(page.locator('.pdf-page').first().locator('.pdf-page-livepreview')).toBeVisible()
 await page.getByRole('button',{name:/^撤销/}).click()
 await expect.poll(pixel).toEqual([255,0,0])
 await page.getByRole('button',{name:/^重做/}).click()
 await expect.poll(pixel).toEqual([0,0,255])
 const draftImage=page.locator('.pdf-page').first().locator('.pdf-imgedit-img').first()
 await draftImage.click()
 await page.getByRole('button',{name:'裁剪',exact:true}).click()
 const crop=page.getByRole('dialog',{name:'裁剪',exact:true})
 const applyCrop=crop.getByRole('button',{name:'应用',exact:true})
 await expect(applyCrop).toBeEnabled()
 const box=await crop.locator('[style*="cursor: move"]').boundingBox()
 const west=await crop.locator('[style*="cursor: ew-resize"]').last().boundingBox()
 await page.mouse.move(west.x+west.width/2,west.y+west.height/2)
 await page.mouse.down()
 await page.mouse.move(west.x+west.width/2+box.width/4,west.y+west.height/2,{steps:4})
 await page.mouse.up()
 await applyCrop.click()
 await expect.poll(pixel).toEqual([255,255,255])
 await expect.poll(()=>pixel(198,60)).toEqual([0,0,255])
 await draftImage.click()
 await page.getByRole('button',{name:'透明度',exact:true}).click()
 await page.getByRole('button',{name:'50%',exact:true}).click()
 await expect.poll(()=>pixel(198,60)).toEqual([127,127,255])
 await page.locator('.pdf-imgedit-hit').click()
 await page.getByRole('button',{name:'去除背景',exact:true}).click()
 await page.getByRole('dialog',{name:'去除背景',exact:true}).getByRole('button',{name:'应用',exact:true}).click()
 await expect.poll(()=>pixel(247,55)).toEqual([255,0,0])
 await expect.poll(()=>pixel(264,72)).toEqual([0,128,0])
 await editImages.click()
 await page.getByRole('button',{name:'开始',exact:true}).click()
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 const assistant=page.locator('.shared-editor-assistant')
 const entry=page.getByRole('button',{name:'AI 助手',exact:true})
 await entry.click()
 await expect(assistant).toBeVisible({timeout:5000})
 const deltas=[
  {tool_calls:[{index:0,id:'sensitive',type:'function',function:{name:'find_sensitive_info',arguments:'{"patterns":["email"]}'}}]},
  {tool_calls:[{index:0,id:'search',type:'function',function:{name:'search_text',arguments:'{"query":"native SECOND page"}'}}]},
  {tool_calls:[{index:0,id:'read',type:'function',function:{name:'read_pages',arguments:'{"start":2}'}}]},
  {tool_calls:[{index:0,id:'highlight',type:'function',function:{name:'markup_text',arguments:'{"page":2,"text":"Native second page","type":"highlight"}'}}]},
  {tool_calls:[{index:0,id:'missing',type:'function',function:{name:'edit_text',arguments:'{"page":2,"old_text":"Native second page","new_text":"Wrong target","occurrence":3}'}}]},
  {tool_calls:[{index:0,id:'paragraph',type:'function',function:{name:'edit_block',arguments:JSON.stringify({page:1,paragraph_text:'starts here',new_text:'Revised paragraph begins.\nRevised paragraph ends.',align:'right'})}}]},
  {tool_calls:[{index:0,id:'move',type:'function',function:{name:'move_text_block',arguments:'{"page":1,"paragraph_text":"starts here","dx":0,"dy":10}'}}]},
  {tool_calls:[{index:0,id:'rewrite',type:'function',function:{name:'edit_text',arguments:'{"page":2,"old_text":"Native second page","new_text":"Native revised","occurrence":2}'}}]},
  {tool_calls:[{index:0,id:'insert',type:'function',function:{name:'insert_text',arguments:'{"page":2,"text":"Original insert","x":24,"y":185,"font_size":12}'}}]},
  {tool_calls:[{index:0,id:'list-inserts',type:'function',function:{name:'list_inserted_text',arguments:'{"page":2}'}}]},
  {tool_calls:[{index:0,id:'edit-insert',type:'function',function:{name:'edit_inserted_text',arguments:'{"text":"Final insert"}'}}]},
  {tool_calls:[{index:0,id:'move-insert',type:'function',function:{name:'move_inserted_text',arguments:'{"dx":10,"dy":5}'}}]},
  {tool_calls:[{index:0,id:'discardable',type:'function',function:{name:'insert_text',arguments:'{"page":2,"text":"Discard this draft","x":60,"y":180}'}}]},
  {tool_calls:[{index:0,id:'delete-insert',type:'function',function:{name:'delete_inserted_text',arguments:'{}'}}]},
  {tool_calls:[{index:0,id:'read-annots',type:'function',function:{name:'read_annotations',arguments:'{"start":2,"end":2}'}}]},
  {tool_calls:[{index:0,id:'edit-note',type:'function',function:{name:'edit_note',arguments:JSON.stringify({page:2,note_id:noteId,text:'Revised browser note'})}}]},
  {tool_calls:[{index:0,id:'reply-note',type:'function',function:{name:'reply_note',arguments:JSON.stringify({page:2,note_id:noteId,text:'Assistant reply'})}}]},
  {tool_calls:[{index:0,id:'add-note',type:'function',function:{name:'add_note',arguments:'{"page":2,"text":"Discardable note","x":100,"y":100}'}}]},
  {tool_calls:[{index:0,id:'delete-note',type:'function',function:{name:'delete_note',arguments:'{}'}}]},
  {tool_calls:[{index:0,id:'keep-note',type:'function',function:{name:'add_note',arguments:'{"page":2,"text":"New review note retained","x":130,"y":100}'}}]},
  {tool_calls:[{index:0,id:'underline',type:'function',function:{name:'markup_text',arguments:'{"page":2,"text":"Native second page","type":"underline"}'}}]},
  {tool_calls:[{index:0,id:'delete-mark',type:'function',function:{name:'delete_markup',arguments:'{"page":2,"type":"underline"}'}}]},
  {tool_calls:[{index:0,id:'fields',type:'function',function:{name:'list_form_fields',arguments:'{}'}}]},
  {tool_calls:[{index:0,id:'preview-batch',type:'function',function:{name:'apply_ops',arguments:'{"dry_run":true,"ops":[{"op":"rotatePages","pages":[1],"dir":90}]}'}}]},
  {tool_calls:[{index:0,id:'invalid-batch',type:'function',function:{name:'apply_ops',arguments:'{"ops":[{"op":"rotatePages","pages":[1],"dir":90},{"op":"setFormValue","value":{"name":"Missing","value":"X"}}]}'}}]},
  {tool_calls:[{index:0,id:'batch',type:'function',function:{name:'apply_ops',arguments:'{"ops":[{"op":"rotatePages","pages":[2],"dir":90},{"op":"setFormValue","value":{"name":"ReviewStatus","value":"Approved"}},{"op":"setMetadata","metadata":{"title":"Reviewed PDF"}}]}'}}]},
  {tool_calls:[{index:0,id:'outline',type:'function',function:{name:'get_outline',arguments:'{}'}}]},
  {tool_calls:[{index:0,id:'blank',type:'function',function:{name:'insert_blank_page',arguments:'{"after_page":2}'}}]},
  {tool_calls:[{index:0,id:'read-blank',type:'function',function:{name:'read_pages',arguments:'{"start":3}'}}]},
  {tool_calls:[{index:0,id:'watermark',type:'function',function:{name:'set_watermark',arguments:'{"text":"Web review copy","angle":0}'}}]},
  {tool_calls:[{index:0,id:'footer',type:'function',function:{name:'set_header_footer',arguments:'{"page_number":true,"start_at":7}'}}]},
  {content:'Read native PDF successfully'},
 ]
 let insertedId
 const network=mockProviderNetwork(t,()=>{
  const delta=deltas.shift();assert.ok(delta)
  const tool=delta.tool_calls?.[0].function
  if(tool?.name==='edit_inserted_text'||tool?.name==='move_inserted_text'){
   insertedId??=network.wire.toString().match(/(Td[a-z0-9]+): page 2/)?.[1]
   assert.ok(insertedId,'list_inserted_text did not return a page 2 draft ID')
   tool.arguments=JSON.stringify({...JSON.parse(tool.arguments),id:insertedId})
  }
  if(tool?.name==='delete_inserted_text'){
   const id=[...network.wire.toString().matchAll(/pt as (Td[a-z0-9]+)/g)].at(-1)?.[1]
   assert.ok(id&&id!==insertedId)
   tool.arguments=JSON.stringify({id})
  }
  if(tool?.name==='delete_note'){
   const id=network.wire.toString().match(/Added note (Pd[a-z0-9]+) on page 2/)?.[1]
   assert.ok(id)
   tool.arguments=JSON.stringify({page:2,note_id:id})
  }
  return Readable.from([Buffer.from('data: '+JSON.stringify({choices:[{delta,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n')])
 })
 const isTurn=req=>req.method()==='POST'&&new URL(req.url()).pathname==='/api/v1/ai/turns'
 const firstTurn=page.waitForRequest(isTurn)
 const readback=[]
 page.on('request',req=>{if(isTurn(req))readback.push(JSON.stringify(req.postDataJSON()))})
 await assistant.getByRole('textbox',{name:'消息'}).fill('请读取第二页')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 const advertised=JSON.stringify((await firstTurn).postDataJSON())
 assert.match(advertised,/"search_text"/)
 assert.match(advertised,/"find_sensitive_info"/)
 assert.match(advertised,/"markup_text"/)
 assert.match(advertised,/"edit_text"/)
 assert.match(advertised,/"edit_block"/)
 assert.match(advertised,/"move_text_block"/)
 assert.match(advertised,/"apply_ops"/)
 assert.match(advertised,/"list_form_fields"/)
 assert.match(advertised,/"insert_blank_page"/)
 assert.match(advertised,/"get_outline"/)
 assert.match(advertised,/"set_watermark"/)
 assert.match(advertised,/"set_header_footer"/)
 for(const name of ['read_annotations','edit_note','reply_note','add_note','delete_note','delete_markup']){
  assert.ok(JSON.parse(advertised).request.tools.some(tool=>tool.name===name),name)
 }
 for(const name of ['insert_text','list_inserted_text','edit_inserted_text','move_inserted_text','delete_inserted_text']){
  assert.ok(JSON.parse(advertised).request.tools.some(tool=>tool.name===name),name)
 }
 await expect(assistant.getByText('Read native PDF successfully')).toBeVisible({timeout:20000})
 const toolResults=readback.flatMap(wire=>JSON.parse(wire).request.messages.flatMap(message=>message.results??[]))
 const output=(id,name)=>{
  const result=toolResults.find(item=>item.id===id)
  assert.equal(result?.name,name,id)
  assert.ok(!result.isError,result.output)
  return result.output
 }
 assert.equal(output('sensitive','find_sensitive_info').split('\n')[0],'Page 2 [email]: fixture@example.com')
 assert.match(output('search','search_text'),/^Page 2: .*Native second page/m)
 const secondPage=output('read','read_pages')
 assert.match(secondPage,/\[Page 2\][\s\S]*Native second page/)
 assert.match(secondPage,/fixture@example\.com/)
 assert.doesNotMatch(secondPage,/Original paragraph/)
 assert.match(output('read-blank','read_pages'),/\[Page 3\]\s*\(unsaved blank page\)/)
 const inserted=output('list-inserts','list_inserted_text')
 assert.ok(inserted.includes(`${insertedId}: page 2, x=24`),inserted)
 assert.match(inserted,/12 pt[^\n]*"Original insert"/)
 const annots=output('read-annots','read_annotations')
 assert.match(annots,/\[Page 2\]/)
 assert.ok(annots.includes('Note '+noteId),annots)
 assert.match(annots,/Reviewer[^\n]*"Saved browser note"/)
 assert.match(annots,/Markup .*highlight/)
 assert.match(output('fields','list_form_fields'),/^ReviewStatus \(text, page 2\) current value: Pending$/m)
 assert.equal(output('outline','get_outline'),'Review bookmark')
 for(const name of ['find_sensitive_info','search_text','read_pages','list_inserted_text','read_annotations','list_form_fields','get_outline']){
  recordVerifiedOfficeEffect('pdf',name)
 }
 assert.ok(readback.some(wire=>wire.includes('Marked 1 occurrence(s) on page 2')))
 assert.ok(readback.some(wire=>wire.includes('Occurrence 3')&&wire.includes('not found')))
 assert.ok(readback.some(wire=>wire.includes('Replaced occurrence 2')&&wire.includes('unsaved')))
 assert.ok(readback.some(wire=>wire.includes('Replaced the paragraph')&&wire.includes('2 reflowed line(s)')))
 assert.ok(readback.some(wire=>wire.includes('Moved the paragraph')&&wire.includes('dy 10 pt')))
 assert.ok(readback.some(wire=>wire.includes('Updated inserted text')&&wire.includes('Moved inserted text')))
 assert.ok(readback.some(wire=>wire.includes('Removed inserted text')))
 assert.ok(readback.some(wire=>wire.includes('Watermark \\"Web review copy\\" applied')))
 assert.ok(readback.some(wire=>wire.includes('Header/footer applied')))
 for(const result of ['ReviewStatus','the document was NOT modified','Nothing was applied (atomic)','Document properties (written on save)']){
  assert.ok(readback.some(wire=>wire.includes(result)),result)
 }
 for(const result of ['Note '+noteId,'Edited note '+noteId,'Replied to note '+noteId,'Deleted note Pd','Removed 1 underline']){
  assert.ok(readback.some(wire=>wire.includes(result)),result)
 }
 await entry.click()
 await expect(assistant).toBeHidden()
 await expect(page.locator('.pdf-thumb')).toHaveCount(3)
 await expect(page.getByText('Native second page',{exact:true}).first()).toBeAttached()
 const save=page.locator('.ribbon-tabs .qa-btn').first()
 const commits=[],fileRoute=`**/api/v1/files/${file.fileId}`
 let stages=0
 await page.route(fileRoute+'/pdf/apply-ops/uploads',async route=>{
  stages++
  const response=await route.fetch()
  if(!response.ok())t.diagnostic('PDF save preparation: '+response.status()+' '+await response.text())
  await route.fulfill({response})
 })
 await page.route(fileRoute+'/commits',async route=>{
  commits.push(route.request().postDataJSON())
  if(commits.length>2)return route.continue()
  const reply=await route.fetch()
  assert.ok(reply.ok(),await reply.text())
  await route.abort()
 })
 const head=async()=>(await (await page.request.get(origin+'/api/v1/files/'+file.fileId)).json()).file.revision
 assert.equal(await head(),file.revision)
 assert.deepEqual(errors,[])
 await expect(save).toBeEnabled({timeout:3000})
 await save.click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-attention','true',{timeout:15000})
 assert.equal(commits.length,2)
 const revision=await head()
 assert.notEqual(revision,file.revision)
 const loadedAfterSave=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/content?revision='+revision))
 await save.click()
 await loadedAfterSave
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveText('已保存',{timeout:15000})
 await expect(save).toBeDisabled()
 assert.equal(stages,1)
 assert.equal(commits.length,3)
 assert.deepEqual(commits,[commits[0],commits[0],commits[0]])
 const savedBytes=await f.files.readFile(f.alice.token,file.fileId,revision)
 const externalText=(bytes,page)=>execFileSync('pdftotext',['-f',String(page),'-l',String(page),'-','-'],{input:bytes,encoding:'utf8'})
 assert.match(externalText(original,1),/Native first page/)
 assert.match(externalText(original,1),/Original paragraph starts here/)
 const externalFirstPage=externalText(savedBytes,1)
 for(const text of ['Manual updated page','Revised paragraph begins.','Revised paragraph ends.']){
  assert.ok(externalFirstPage.includes(text),externalFirstPage)
 }
 assert.doesNotMatch(externalFirstPage,/Native first page|Original paragraph starts here|Original paragraph ends here/)
 const externalSecondPage=externalText(savedBytes,2)
 assert.match(externalSecondPage,/Native revised/)
 assert.match(externalSecondPage,/Final insert/)
 assert.doesNotMatch(externalSecondPage,/Original insert|Discard this draft/)
 const savedImage=await readImageSource(savedBytes,0,[192,148,228,196])
 assert.deepEqual([...savedImage.bgra.subarray(0,4)],[255,0,0,128])
 const savedCutout=await readImageSource(savedBytes,0,[244,148,284,188])
 assert.equal(savedCutout.bgra[3],0)
 const center=(Math.floor(savedCutout.height/2)*savedCutout.width+Math.floor(savedCutout.width/2))*4
 assert.deepEqual([...savedCutout.bgra.subarray(center,center+4)],[0,128,0,255])
 const persisted=await PDFDocument.load(savedBytes)
 const stampLeaves=await readPdfLeafObjects(savedBytes)
 for(const i of [0,1,2]){
  const text=stampLeaves.filter(leaf=>leaf.page===i).map(leaf=>leaf.text)
  assert.ok(text.includes('Web review copy')&&text.includes(`${7+i} / 3`),JSON.stringify(text))
 }
 assert.equal(persisted.getTitle(),'Reviewed PDF')
 assert.equal(persisted.getForm().getTextField('ReviewStatus').getText(),'Approved')
 const annotations=persisted.getPage(1).node.Annots().asArray().map(ref=>persisted.context.lookup(ref))
 const subtype=dict=>String(dict.get(PDFName.of('Subtype')))
 const notes=annotations.filter(dict=>subtype(dict)==='/Text')
 const contents=dict=>dict.lookup(PDFName.of('Contents')).decodeText()
 const root=notes.find(dict=>contents(dict)==='Revised browser note')
 const reply=notes.find(dict=>dict.has(PDFName.of('IRT')))
 assert.equal(notes.length,3)
 assert.ok(root&&!root.has(PDFName.of('IRT')))
 assert.ok(notes.some(dict=>!dict.has(PDFName.of('IRT'))&&contents(dict)==='New review note retained'))
 assert.ok(notes.every(dict=>contents(dict)!=='Discardable note'))
 assert.equal(root.lookup(PDFName.of('Contents')).decodeText(),'Revised browser note')
 assert.equal(root.lookup(PDFName.of('T')).decodeText(),'Reviewer')
 assert.equal(reply.lookup(PDFName.of('IRT')),root)
 assert.equal(reply.lookup(PDFName.of('Contents')).decodeText(),'Assistant reply')
 assert.equal(annotations.filter(dict=>subtype(dict)==='/Underline').length,0)
 assert.equal(annotations.filter(dict=>subtype(dict)==='/Highlight').length,1)
 const leaves=stampLeaves.filter(item=>item.type===1&&item.text!=='Web review copy'&&!/^[7-9] \/ 3$/.test(item.text??''))
 const firstPage=leaves.filter(item=>item.page===0)
 assert.deepEqual(firstPage.map(item=>item.text).sort(),['Manual updated page','Revised paragraph begins.','Revised paragraph ends.'])
 assert.deepEqual(firstPage.find(item=>item.text==='Manual updated page').fill.slice(0,3),[0,51,153])
 assert.ok(firstPage.filter(item=>item.text.startsWith('Revised')).every(item=>item.matrix[4]>24))
 assert.deepEqual(firstPage.filter(item=>item.text.startsWith('Revised')).map(item=>item.matrix[5]).sort((a,b)=>b-a),[62,48])
 const savedText=leaves.filter(item=>item.page===1)
 assert.deepEqual(savedText.map(item=>item.text).sort(),['Final insert','Native revised','Native second page','fixture@example.com'])
 assert.deepEqual(savedText.find(item=>item.text==='Final insert').matrix.slice(4),[34,38])
 assert.ok(savedText.find(item=>item.text==='Native revised').bounds[1]<savedText.find(item=>item.text==='Native second page').bounds[1])
 assert.deepEqual(persisted.getPages().map(page=>page.getRotation().angle),[0,90,0])
 assert.deepEqual(persisted.getPage(2).getSize(),{width:240,height:300})
 assert.deepEqual(stampLeaves.filter(item=>item.page===2).map(item=>item.text).sort(),['9 / 3','Web review copy'])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 const refreshed=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/content?revision='+revision))
 await page.reload()
 await refreshed
 await expect(page.locator('.pdf-thumb')).toHaveCount(3)
 await page.locator('.pdf-thumb').nth(1).click()
 await expect(page.getByText('Native revised',{exact:true}).first()).toBeAttached()
 const count=await f.transactions.withPrincipalTransaction({kind:'session',token:f.alice.token},async connection=>(await connection.query('SELECT count(*)::int AS count FROM file_revisions WHERE file_id=$1',[file.fileId])).rows[0].count)
 assert.equal(count,2)
 deltas.push(
  {tool_calls:[{index:0,id:'clear-watermark',type:'function',function:{name:'set_watermark',arguments:'{"text":""}'}}]},
  {content:'Removal queued'},
 )
 await entry.click()
 await assistant.getByRole('textbox',{name:'消息'}).fill('请清除之前保存的水印，保留页脚')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 await expect(assistant.getByText('Removal queued',{exact:true})).toBeVisible({timeout:20000})
 assert.ok(readback.some(wire=>wire.includes('Removal of the managed watermark is queued')))
 assert.equal(await head(),revision)
 await save.click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveText('已保存',{timeout:15000})
 const clearedRevision=await head()
 assert.notEqual(clearedRevision,revision)
 const cleared=await readPdfLeafObjects(await f.files.readFile(f.alice.token,file.fileId,clearedRevision))
 assert.ok(!cleared.some(leaf=>leaf.text==='Web review copy'))
 for(const index of [0,1,2])assert.ok(cleared.some(leaf=>leaf.page===index&&leaf.text===`${7+index} / 3`))
 for(const effect of [
  'apply_ops.setFormValue','apply_ops.setMetadata','edit_block','move_text_block',
  'edit_text','insert_text','edit_inserted_text','move_inserted_text','delete_inserted_text',
  'add_note','edit_note','reply_note','delete_note','markup_text','delete_markup','insert_blank_page',
  'set_watermark','set_header_footer',
 ]) recordVerifiedOfficeEffect('pdf',effect)

 if(liveImageConfig){
  const {entry:live}=JSON.parse(await readFile(liveImageConfig,'utf8'))
  assert.ok(live?.enabled&&live?.apiKey&&live?.kind==='chat','Enabled live chat model configuration required')
  await modelSettings.saveGlobalConfig(f.adminSigned.token,configured.revision,{upserts:[{...live,id:'fixture'}],defaults:{chat:'fixture'}})
  t.mock.restoreAll()
 }
 // The manual erase patch spans the middle image, which also has an assistant draft.
 const mixed=await PDFDocument.create(),mixedPage=mixed.addPage([300,240])
 const sharedImage=await mixed.embedPng(PNG.sync.write(pattern))
 const lefts=[60,130,200]
 for(const x of lefts)mixedPage.drawImage(sharedImage,{x,y:148,width:40,height:40})
 const approval=mixed.getForm().createCheckBox('Approved')
 approval.addToPage(mixedPage,{x:30,y:40,width:18,height:18})
 approval.check()
 const mixedOriginal=Buffer.from(await mixed.save())
 const mixedFile=(await importFile(f,f.alice.token,mixedOriginal,'native-ribbon-and-assistant.pdf')).file
 const mixedHead=async()=>(await f.files.openFile(f.alice.token,mixedFile.fileId)).file.revision
 await page.goto(origin+'/native-pdf/?fileId='+mixedFile.fileId)
 await page.getByRole('button',{name:'编辑',exact:true}).click()
 await editImages.click()
 const hits=page.locator('.pdf-imgedit-hit')
 await expect(hits).toHaveCount(3)
 for(const x of [60,200]){
  await (x===60?hits.first():hits.last()).click()
  const erasePreview=page.waitForResponse(response=>{
   if(!response.url().endsWith('/pdf/image-previews/query'))return false
   const {operation}=response.request().postDataJSON()
   return operation.kind==='erase'&&operation.excludeRects.some(rect=>rect[0]===x)
  },{timeout:20000})
  await page.getByRole('button',{name:'水平翻转',exact:true}).click()
  const preview=await erasePreview
  assert.ok(preview.ok(),await preview.text())
  await expect.poll(()=>pixel(x+8,65),{timeout:10000}).toEqual([0,0,255])
 }
 await editImages.click()
 await page.getByRole('button',{name:'开始',exact:true}).click()
 await expect.poll(()=>pixel(138,65)).toEqual([255,0,0])
 if(!liveImageConfig)deltas.push(
  {tool_calls:[{index:0,id:'assistant-list',type:'function',function:{name:'list_page_images',arguments:'{"page":1}'}}]},
  {tool_calls:[{index:0,id:'assistant-flip',type:'function',function:{name:'flip_image',arguments:'{"page":1,"image_number":2,"axis":"horizontal"}'}}]},
  {content:'Middle image flip queued'},
 )
 const imageReadbackStart=readback.length
 await entry.click()
 await submitPdfAssistantPrompt(page,assistant,'先用 list_page_images 列出第 1 页的内嵌图片。按位置找出横向居中的图片，只用 flip_image 水平翻转这张图片一次。保留两侧的待保存编辑与表单。我会手动保存。')
 const readImageTurn=()=>readback.slice(imageReadbackStart)
 await expect.poll(()=>readImageTurn().some(wire=>wire.includes('Image 2 on page 1 has a pending flip_image edit.')),{timeout:liveImageConfig?90000:20000}).toBe(true)
 const imageList=readImageTurn().flatMap(wire=>JSON.parse(wire).request.messages.flatMap(message=>message.results??[]))
  .find(result=>result.name==='list_page_images'&&!result.isError)
 assert.match(imageList?.output??'',/image 2: 40 × 40 pt at x=130, y=52/)
 recordVerifiedOfficeEffect('pdf','list_page_images')
 if(!liveImageConfig)await expect(assistant.getByText('Middle image flip queued',{exact:true})).toBeVisible({timeout:20000})
 await expect(assistant.getByRole('button',{name:'停止',exact:true})).toHaveCount(0,{timeout:liveImageConfig?60000:10000})
 await entry.click()
 for(const x of lefts)await expect.poll(()=>pixel(x+8,65),{timeout:10000}).toEqual([0,0,255])
 await expect.poll(()=>pixel(138,65,'.pdf-thumb-box')).toEqual([0,0,255])
 await page.getByRole('button',{name:/^撤销/}).click()
 await expect.poll(()=>pixel(138,65)).toEqual([255,0,0])
 await expect.poll(()=>pixel(68,65)).toEqual([0,0,255])
 await page.getByRole('button',{name:/^重做/}).click()
 await expect.poll(()=>pixel(138,65),{timeout:10000}).toEqual([0,0,255])
 assert.equal(await mixedHead(),mixedFile.revision)
 await save.click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveText('已保存',{timeout:15000})
 const mixedRevision=await mixedHead()
 assert.notEqual(mixedRevision,mixedFile.revision)
 const mixedBytes=await f.files.readFile(f.alice.token,mixedFile.fileId,mixedRevision)
 for(const x of lefts){
  const image=await readImageSource(mixedBytes,0,[x,148,x+40,188])
  assert.deepEqual([...image.bgra.subarray(0,4)],[255,0,0,255])
 }
 const renderFirstPage=bytes=>PNG.sync.read(execFileSync('pdftoppm',['-png','-r','72','-f','1','-l','1','-singlefile','-'],{input:bytes}))
 const originalRaster=renderFirstPage(mixedOriginal),savedRaster=renderFirstPage(mixedBytes)
 assert.deepEqual([originalRaster.width,originalRaster.height,savedRaster.width,savedRaster.height],[300,240,300,240])
 for(const x of lefts){
  const index=(65*savedRaster.width+x+8)*4
  assert.deepEqual([...originalRaster.data.subarray(index,index+4)],[255,0,0,255])
  const [red,green,blue,alpha]=savedRaster.data.subarray(index,index+4)
  assert.ok(red<=2&&green<=2&&blue>=253&&alpha===255,`Poppler pixel at ${x+8},65: ${[red,green,blue,alpha]}`)
 }
 assert.equal(pdfInsertFormState(await PDFDocument.load(mixedBytes)),pdfInsertFormState(await PDFDocument.load(mixedOriginal)))
 assert.deepEqual(await f.files.readFile(f.alice.token,mixedFile.fileId,mixedFile.revision),mixedOriginal)
 const mixedReload=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/content?revision='+mixedRevision))
 await page.reload()
 await mixedReload
 await expect.poll(()=>pixel(138,65),{timeout:15000}).toEqual([0,0,255])
 assert.deepEqual(errors,[])
})


async function chooseLocalPdfAttachment(page){
 await page.getByRole('button',{name:'Add attachment',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'Choose a PDF attachment',exact:true})
 await expect(dialog).toBeVisible({timeout:5000})
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),dialog.getByRole('button',{name:'Choose local file…',exact:true}).click()])
 return chooser
}

test('native Web PDF saves and exports workspace and 20 MiB local attachments',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const pdf=await PDFDocument.create();pdf.addPage([240,300]).drawText('Attachment boundary fixture',{x:20,y:240})
 const original=Buffer.from(await pdf.save()),{file}=await importFile(f,f.alice.token,original,'attachments.pdf')
 const empty=Buffer.alloc(0),{file:workspaceFile}=await importFile(f,f.alice.token,empty,'empty-workspace.csv')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1420,height:900},acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 const panel=async()=>{
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
  await page.getByRole('button',{name:'View',exact:true}).click()
  await page.getByRole('button',{name:'Attachments',exact:true}).click()
 }
 await panel()
 const workspacePicker=page.getByRole('dialog',{name:'Choose a PDF attachment',exact:true})
 const openWorkspacePicker=async()=>{
  await page.getByRole('button',{name:'Add attachment',exact:true}).click()
  await expect(workspacePicker).toBeVisible({timeout:5000})
 }
 await openWorkspacePicker()
 await workspacePicker.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(workspacePicker).toHaveCount(0)
 await expect(page.locator('.pdf-attachment')).toHaveCount(0)
 await openWorkspacePicker()
 await workspacePicker.getByRole('combobox',{name:'File type',exact:true}).selectOption('csv')
 await workspacePicker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(workspaceFile.fileId)
 const [workspaceRead]=await Promise.all([
  page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${workspaceFile.fileId}/content`),
  workspacePicker.getByRole('button',{name:'Use selected file',exact:true}).click(),
 ])
 assert.ok(workspaceRead.ok())
 assert.equal(new URL(workspaceRead.url()).searchParams.get('revision'),workspaceFile.revision)
 await expect(page.locator('.pdf-attachment-name[title="empty-workspace.csv"]')).toBeVisible()
 const large=Buffer.alloc(20*1024*1024,0xa5)
 large.set(Buffer.from('PDF attachment starts here'))
 large[large.length-1]=0x5a
 const attachments=[['empty.txt',empty],['large.bin',large]]
 for(const [name,buffer] of attachments){
  const picker=await chooseLocalPdfAttachment(page)
  await picker.setFiles({name,mimeType:'application/octet-stream',buffer})
  await expect(page.locator(`.pdf-attachment-name[title="${name}"]`)).toBeVisible({timeout:6000})
 }
 const extra=await chooseLocalPdfAttachment(page)
 await extra.setFiles({name:'extra.txt',mimeType:'text/plain',buffer:Buffer.from('x')})
 await expect(page.getByText('New attachments can total up to 20 MiB per save.')).toBeVisible()
 await expect(page.locator('.pdf-attachment-name[title="extra.txt"]')).toHaveCount(0)
 const {file:oversized}=await importFile(f,f.alice.token,Buffer.from('x'),'workspace-overflow.csv')
 const overflowReads=[]
 const trackOverflow=request=>{
  if(new URL(request.url()).pathname===`/api/v1/files/${oversized.fileId}/content`)overflowReads.push(request.url())
 }
 page.on('request',trackOverflow)
 await openWorkspacePicker()
 await workspacePicker.getByRole('combobox',{name:'File type',exact:true}).selectOption('csv')
 await workspacePicker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(oversized.fileId)
 await workspacePicker.getByRole('button',{name:'Use selected file',exact:true}).click()
 await expect(page.getByText('The selected files exceed the combined size limit.')).toBeVisible()
 page.off('request',trackOverflow)
 assert.deepEqual(overflowReads,[])
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(head,{timeout:35000}).not.toBe(file.revision)
 const revision=await head()
 await page.reload()
 await panel()
 for(const [name,buffer] of [['empty-workspace.csv',empty],...attachments]){
  const entry=page.locator('.pdf-attachment').filter({has:page.getByText(name,{exact:true})})
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:20000}),entry.getByRole('button',{name:'Export',exact:true}).click()])
  assert.equal(download.suggestedFilename(),name)
  assert.deepEqual(await readFile(await download.path()),buffer)
 }
 assert.equal(await head(),revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 assert.equal((await f.files.openFile(f.alice.token,workspaceFile.fileId)).file.revision,workspaceFile.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,workspaceFile.fileId,workspaceFile.revision),empty)
})

test('native Web PDF compares local files and downloads page images and an embedded attachment',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en'})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300]).drawText('Alpha Beta',{x:30,y:200,size:14})
 const attachment=Buffer.from('Embedded test content')
 await pdf.attach(attachment,'evidence.txt',{mimeType:'text/plain'})
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'comparison.v2..pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Compare',exact:true}).click()
 const picker=page.getByRole('dialog',{name:'Select a PDF to compare',exact:true})
 await page.locator('.pdf-compare-pick').click()
 await expect(picker).toBeVisible()
 const [chooser]=await Promise.all([page.waitForEvent('filechooser'),picker.getByRole('button',{name:'Choose local file…',exact:true}).click()])
 const split=await PDFDocument.create(),splitPage=split.addPage([240,300])
 splitPage.drawText('Alpha',{x:30,y:200,size:14})
 splitPage.drawText('Beta',{x:40,y:190,size:14})
 const splitBytes=Buffer.from(await split.save())
 const desktop=await import('../../../pdf/src/main/read-text.ts')
 const desktopOriginal=(await desktop.readPdfText(original)).pages.map(page=>page.text)
 assert.deepEqual((await desktop.readPdfText(splitBytes)).pages.map(page=>page.text),desktopOriginal)
 const writes=[]
 let engineLoads=0
 const trackComparison=request=>{
  const path=new URL(request.url()).pathname
  const readingChat=path.endsWith('/assistant-chat')&&request.postDataJSON()?.updates?.length===0
  if(!readingChat&&!['GET','HEAD'].includes(request.method()))writes.push(path)
  if(/\/pdfium-[^/]+\.wasm$/.test(request.url()))engineLoads++
 }
 page.on('request',trackComparison)
 await chooser.setFiles({name:'same-text.pdf',mimeType:'application/pdf',buffer:splitBytes})
 await expect(page.getByText('Both documents carry the same text')).toBeVisible({timeout:10000})
 const changed=await PDFDocument.create(),changedPage=changed.addPage([240,300])
 changedPage.drawText('Alpha Beta',{x:30,y:200,size:14})
 changedPage.drawText('Extra comparison line',{x:30,y:120,size:14})
 changed.addPage([240,300]).drawText('Appendix')
 const comparisonBytes=Buffer.from(await changed.save())
 const {file:comparison}=await importFile(f,f.alice.token,comparisonBytes,'extra-line.pdf')
 await page.locator('.pdf-compare-pick').click()
 await picker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(comparison.fileId)
 await f.files.renameFile(f.alice.token,comparison.fileId,'Revised comparison.pdf')
 const contentPath='/api/v1/files/'+comparison.fileId+'/content'
 const reading=Promise.withResolvers(),release=Promise.withResolvers()
 await page.route(url=>url.pathname===contentPath,async route=>{
  reading.resolve()
  await release.promise
  await route.continue()
 },{times:1})
 const workspaceResponse=page.waitForResponse(response=>new URL(response.url()).pathname===contentPath)
 await picker.getByRole('button',{name:'Use selected file',exact:true}).click()
 const swap=page.getByRole('button',{name:'Swap old and new',exact:true})
 try{
  await reading.promise
  await swap.click()
 }finally{release.resolve()}
 const workspaceRead=await workspaceResponse
 assert.ok(workspaceRead.ok())
 assert.equal(new URL(workspaceRead.url()).searchParams.get('revision'),comparison.revision)
 await expect(page.locator('.pdf-compare-other')).toHaveText('Revised comparison.pdf',{timeout:10000})
 const sharedPage=page.getByRole('button',{name:/^Page 1 [−+]/})
 const appendix=page.getByRole('button',{name:/^Page 2 [−+]/})
 await expect(sharedPage).toBeEnabled()
 await expect(appendix).toBeDisabled()
 await expect(appendix).toHaveText(/−1 lines/)
 await expect(sharedPage).toHaveText(/−1 lines/)
 await swap.click()
 await expect(appendix).toBeDisabled()
 await expect(appendix).toHaveText(/\+1 lines/)
 await expect(sharedPage).toHaveText(/\+1 lines/)
 await sharedPage.click()
 assert.equal((await f.files.openFile(f.alice.token,comparison.fileId)).file.revision,comparison.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,comparison.fileId,comparison.revision),comparisonBytes)
 page.off('request',trackComparison)
 assert.deepEqual(writes,[])
 assert.equal(engineLoads,1)
 await page.getByRole('button',{name:'Attachments',exact:true}).click()
 await expect(page.getByRole('button',{name:'Add attachment',exact:true})).toBeEnabled()
 const [embedded]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export',exact:true}).click()])
 assert.equal(embedded.suggestedFilename(),'evidence.txt')
 assert.deepEqual(await readFile(await embedded.path()),attachment)

 await page.getByRole('button',{name:'Home',exact:true}).click()
 await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
 await expect(page.getByRole('button',{name:'PDF to Markdown',exact:true})).toBeEnabled()
 const [images]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export as PNG',exact:true}).click()])
 assert.equal(images.suggestedFilename(),'comparison.v2.-png.zip')
 const archive=await JSZip.loadAsync(await readFile(await images.path()))
 assert.deepEqual(Object.keys(archive.files),['comparison.v2.-p1.png'])
 const raster=PNG.sync.read(await archive.file('comparison.v2.-p1.png').async('nodebuffer'))
 assert.deepEqual([raster.width,raster.height],[500,625])
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await page.getByRole('button',{name:'View',exact:true}).click()
 if(!await page.getByRole('button',{name:'Add attachment',exact:true}).isVisible()){
  await page.getByRole('button',{name:'Attachments',exact:true}).click()
 }
 const addedBytes=Buffer.from('New browser attachment')
 const pickAttachment=await chooseLocalPdfAttachment(page)
 await pickAttachment.setFiles({name:'added.txt',mimeType:'text/plain',buffer:addedBytes})
 await expect(page.locator('.pdf-attachment-name[title="added.txt"]')).toBeVisible()
 const {default:officeCrypto}=await import('officecrypto-tool')
 const protectedName='protected-attachment.docx'
 const openPassword='attachment fixture password'
 const protectedBytes=Buffer.from(officeCrypto.encrypt(await docxBytes(),{password:openPassword}))
 const stage=await f.files.stageUpload(f.alice.token,{name:protectedName,size:protectedBytes.length})
 await f.files.receiveUpload(f.alice.token,stage.uploadId,protectedBytes,{password:openPassword,format:'docx'})
 const {file:protectedFile}=await f.files.finishUpload(f.alice.token,stage.uploadId)
 assert.equal((await f.files.openFile(f.alice.token,protectedFile.fileId)).documentPasswordProtected,true)
 await page.getByRole('button',{name:'Add attachment',exact:true}).click()
 const attachmentPicker=page.getByRole('dialog',{name:'Choose a PDF attachment',exact:true})
 await attachmentPicker.getByRole('combobox',{name:'File type',exact:true}).selectOption('docx')
 await attachmentPicker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(protectedFile.fileId)
 await attachmentPicker.getByRole('button',{name:'Use selected file',exact:true}).click()
 await expect(page.locator('.pdf-attachment-name[title="protected-attachment.docx"]')).toBeVisible()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await page.getByRole('button',{name:'Home',exact:true}).click()
 await page.getByRole('button',{name:'PDF Converter',exact:true}).click()
 const [afterSave]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export as JPG',exact:true}).click()])
 assert.equal(afterSave.suggestedFilename(),'comparison.v2.-jpg.zip')
 const afterZip=await JSZip.loadAsync(await readFile(await afterSave.path()))
 assert.deepEqual(Object.keys(afterZip.files),['comparison.v2.-p1.jpg'])
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Attachments',exact:true}).click()
 for(const [name,bytes] of [['added.txt',addedBytes],[protectedName,protectedBytes]]){
  const added=page.locator('.pdf-attachment').filter({has:page.getByText(name,{exact:true})})
  const [stored]=await Promise.all([page.waitForEvent('download'),added.getByRole('button',{name:'Export',exact:true}).click()])
  assert.equal(stored.suggestedFilename(),name)
  assert.deepEqual(await readFile(await stored.path()),bytes)
 }
 assert.equal((await f.files.openFile(f.alice.token,protectedFile.fileId)).file.revision,protectedFile.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,protectedFile.fileId,protectedFile.revision),protectedBytes)
})

test('native Web PDF saves exported attachments to a workspace folder and recovers a lost receipt',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const workspace=createWorkspaceService(f.transactions)
 const sourceFolder=await workspace.createFolder(f.alice.token,{name:'Reports',parentId:null})
 const destination=await workspace.createFolder(f.alice.token,{name:'Exported attachments',parentId:null})
 const evidence=await docxBytes()
 const pdf=await PDFDocument.create()
 pdf.addPage().drawText('Attachment export fixture')
 await pdf.attach(evidence,'evidence.docx')
 await pdf.attach(Buffer.alloc(0),'blank.csv')
 const longAttachment='notes-'+'x'.repeat(200)+'.txt'
 const unicodeStem='报'.repeat(81)+'📈'
 const textAttachments=[
  [longAttachment,longAttachment,Buffer.from('Meeting notes')],
  [unicodeStem+'🧾归档.资料',unicodeStem+'.资料',Buffer.from('附件正文')],
 ]
 for(const [name,,bytes] of textAttachments)await pdf.attach(bytes,name)
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'attachments-source.pdf')
 await workspace.moveFile(f.alice.token,file.fileId,{folderId:sourceFolder.id})
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({acceptDownloads:true})
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 await expect(frame.locator('html')).toHaveAttribute('data-document-loading','ready')
 await frame.getByRole('button',{name:'View',exact:true}).click()
 await frame.getByRole('button',{name:'Attachments',exact:true}).click()
 const exportButton=name=>frame.locator('.pdf-attachment').filter({has:frame.getByText(name,{exact:true})}).getByRole('button',{name:'Export',exact:true})
 const dialog=frame.getByRole('dialog',{name:'Save a copy to your workspace',exact:true})
 const name=dialog.getByRole('textbox',{name:'File name',exact:true})
 const folder=dialog.getByRole('combobox',{name:'Folder',exact:true})
 for(const [originalName,downloadName,bytes] of textAttachments){
  const [textFile]=await Promise.all([page.waitForEvent('download'),exportButton(originalName).click()])
  assert.equal(textFile.suggestedFilename(),downloadName)
  assert.deepEqual(await readFile(await textFile.path()),bytes)
 }
 await exportButton('evidence.docx').click()
 await expect(name).toHaveValue('evidence.docx',{timeout:5000})
 await expect(folder).toHaveValue(sourceFolder.id)
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
 await exportButton('evidence.docx').click()
 const [download]=await Promise.all([page.waitForEvent('download'),dialog.getByRole('button',{name:'Download attachment',exact:true}).click()])
 assert.equal(download.suggestedFilename(),'evidence.docx')
 assert.deepEqual(await readFile(await download.path()),evidence)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)

 const finishes=[]
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(finishes.length===1){
   const response=await route.fetch()
   assert.equal(response.status(),200)
   return route.abort()
  }
  return route.continue()
 })
 await exportButton('evidence.docx').click()
 await name.fill('Audit evidence')
 await folder.selectOption(destination.id)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=frame.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:20000})
 await confirm.click()
 await expect(confirm).toHaveCount(0)
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 const saved=(await workspace.listFiles(f.alice.token,{folderId:destination.id})).files
 assert.deepEqual(saved.map(item=>item.name),['Audit evidence.docx'])
 const auditCopy=(await f.files.openFile(f.alice.token,saved[0].id)).file
 assert.deepEqual(await f.files.readFile(f.alice.token,auditCopy.fileId,auditCopy.revision),evidence)
 await expect(page).toHaveURL(origin+'/#/file/'+file.fileId)

 await exportButton('blank.csv').click()
 await expect(name).toHaveValue('blank.csv')
 await folder.selectOption(destination.id)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(frame.getByText('Saved copy: blank.csv',{exact:true})).toBeVisible({timeout:20000})
 const copies=(await workspace.listFiles(f.alice.token,{folderId:destination.id})).files
 assert.deepEqual(copies.map(item=>item.name).sort(),['Audit evidence.docx','blank.csv'])
 const emptyId=copies.find(item=>item.name==='blank.csv').id
 const emptyCopy=(await f.files.openFile(f.alice.token,emptyId)).file
 assert.deepEqual(await f.files.readFile(f.alice.token,emptyCopy.fileId,emptyCopy.revision),Buffer.alloc(0))
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Web PDF publishes and opens mixed workspace and local PDFs as one workspace copy',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const workspace=createWorkspaceService(f.transactions)
 const folder=await workspace.createFolder(f.alice.token,{name:'Merged reports',parentId:null})
 const makePdf=async widths=>{
  const doc=await PDFDocument.create()
  for(const width of widths)doc.addPage([width,300]).drawText('Page '+width)
  if(widths.length===2){
   const [first,second]=doc.getPages()
   const name=PDFString.of('Next page')
   doc.catalog.set(PDFName.of('Names'),doc.context.obj({Dests:{Names:[name,[second.ref,'Fit']]}}))
   doc.catalog.set(PDFName.of('PageLabels'),doc.context.obj({Nums:[0,{S:'r',St:3}]}))
   const root=doc.context.obj({Type:'Outlines',Count:1}),rootRef=doc.context.register(root)
   const bookmark=doc.context.register(doc.context.obj({Title:PDFString.of('Donor chapter'),Parent:rootRef,Dest:name}))
   root.set(PDFName.of('First'),bookmark);root.set(PDFName.of('Last'),bookmark)
   doc.catalog.set(PDFName.of('Outlines'),rootRef)
   first.node.addAnnot(doc.context.register(doc.context.obj({
    Type:'Annot',Subtype:'Link',Rect:[10,230,110,275],Dest:name,
   })))
  }
  const field=doc.getForm().createTextField('customer')
  field.addToPage(doc.getPage(0),{x:30,y:160,width:120,height:22});field.setText('Customer '+widths[0])
  await doc.attach(Buffer.from('Attachment '+widths[0]),'report.txt',{mimeType:'text/plain'})
  return Buffer.from(await doc.save())
 }
 const original=await makePdf([240])
 const stem='合'.repeat(80)+'📁'
 const {file}=await importFile(f,f.alice.token,original,stem+'季度.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url))})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext({acceptDownloads:true}),page=await context.newPage()
 const errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 const source=frame(file.fileId)
 await expect(source.locator('html')).toHaveAttribute('data-document-loading','ready')
 await source.getByRole('button',{name:'Pages',exact:true}).click()
 await source.getByRole('button',{name:'Rotate right',exact:true}).click()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const merge=source.getByRole('button',{name:'Merge PDF',exact:true})
 const sources=source.getByRole('dialog',{name:'Select PDFs to merge',exact:true})
 const pickLocal=async()=>{
  await expect(sources).toBeVisible({timeout:5000})
  return (await Promise.all([
   page.waitForEvent('filechooser',{timeout:5000}),
   sources.getByRole('button',{name:'Choose local files…',exact:true}).click(),
  ]))[0]
 }
 await merge.click()
 const canceled=await pickLocal()
 await canceled.setFiles([])
 await sources.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(source.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 assert.equal(await head(),file.revision)
 await merge.click()
 const selected=await pickLocal()
 assert.equal(selected.isMultiple(),true)
 const {createPdfStampsJob}=await import('../../server/src/pdf/stamps-job.mjs')
 const donor=await createPdfStampsJob({allowAcroForm:true}).execute(await makePdf([250,260]),JSON.stringify({
  version:1,action:'stamps',operation:{op:'set_header_footer',header_left:'Donor header',page_number:true},
 }))
 const inputs=[
  {name:'z-first.pdf',mimeType:'application/pdf',buffer:donor.bytes},
  {name:'a-second.pdf',mimeType:'application/pdf',buffer:await makePdf([270])},
 ]
 await selected.setFiles(inputs)
 const use=sources.getByRole('button',{name:'Use selected files',exact:true})
 await use.click()
 const destination=source.getByRole('dialog',{name:'Save a copy to your workspace'})
 await expect(destination.getByRole('textbox',{name:'File name'})).toHaveValue(stem+'-merged.pdf',{timeout:5000})
 await destination.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(source.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 assert.equal(await head(),file.revision)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)

 const occupied=(await importFile(f,f.alice.token,original,'Client packet.PDF')).file
 await workspace.moveFile(f.alice.token,occupied.fileId,{folderId:folder.id})
 const donors=[]
 for(const input of inputs)donors.push((await importFile(f,f.alice.token,input.buffer,input.name)).file)
 await merge.click()
 const search=sources.getByRole('searchbox',{name:'Search files',exact:true})
 const list=sources.getByRole('listbox',{name:'Workspace files',exact:true})
 const add=sources.getByRole('button',{name:'Add selected file',exact:true})
 await expect(use).toBeDisabled()
 for(const [index,input] of inputs.entries()){
  await search.fill(input.name)
  await expect(list.getByRole('option',{name:input.name,exact:true})).toHaveCount(1)
  await list.selectOption(donors[index].fileId)
  await add.click()
  await expect(add).toBeDisabled()
 }
 const order=sources.getByRole('list',{name:'Merge order',exact:true}).getByRole('listitem')
 await sources.getByRole('button',{name:'Remove a-second.pdf',exact:true}).click()
 await expect(order).toHaveCount(1)
 const mixedLocal=await pickLocal()
 await mixedLocal.setFiles([inputs[1]])
 await expect(order).toHaveText([/^z-first\.pdf/, /^Local \/ a-second\.pdf/])
 const later=order.first().getByRole('button',{name:'Move z-first.pdf down'})
 await expect(order.first().getByRole('button',{name:'Move z-first.pdf up'})).toBeDisabled()
 await later.click()
 await expect(order).toHaveText([/^Local \/ a-second\.pdf/, /^z-first\.pdf/])
 await expect(order.last().getByRole('button',{name:'Move z-first.pdf down'})).toBeDisabled()
 await use.click()
 await destination.getByRole('textbox',{name:'File name'}).fill('Client packet')
 await destination.getByRole('combobox',{name:'Folder',exact:true}).selectOption(folder.id)
 let copy
 const finishes=[]
 await page.route(/\/api\/v1\/uploads\/[^/]+\/finish(?:\?.*)?$/,async route=>{
  finishes.push(route.request().url())
  if(finishes.length!==1)return route.continue()
  const committed=await route.fetch()
  assert.equal(committed.status(),200)
  copy=(await committed.json()).file
  await route.abort()
 })
 await destination.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=source.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:20000})
 assert.ok(copy)
 await confirm.click()
 await expect(page).toHaveURL(origin+'/#/file/'+copy.fileId)
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 const copies=(await workspace.listFiles(f.alice.token,{folderId:folder.id})).files
 assert.equal(copies.length,2)
 assert.equal(copies.find(item=>item.id===copy.fileId)?.name,'Client packet-2.pdf')
 assert.equal(copies.find(item=>item.id===occupied.fileId)?.name,'Client packet.PDF')
 assert.equal((await f.files.openFile(f.alice.token,occupied.fileId)).file.revision,occupied.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,occupied.fileId,occupied.revision),original)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,5)
 for(const [index,donor] of donors.entries()){
  assert.equal((await f.files.openFile(f.alice.token,donor.fileId)).file.revision,donor.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,donor.fileId,donor.revision),Buffer.from(inputs[index].buffer))
 }
 const downloaded=await f.files.readFile(f.alice.token,copy.fileId,copy.revision)
 const merged=await PDFDocument.load(downloaded)
 assert.deepEqual(merged.getPages().map(p=>p.getWidth()),[240,270,250,260])
 assert.equal(merged.getPage(0).getRotation().angle,90)
 const next=merged.getPage(2).node.Annots().lookup(0,PDFDict).lookup(PDFName.of('Dest'),PDFArray)
 assert.equal(String(next.get(0)),String(merged.getPage(3).ref))
 const fields=['customer','customer_2','customer_3'].map(name=>merged.getForm().getTextField(name))
 assert.deepEqual(fields.map(field=>field.getText()),['Customer 240','Customer 270','Customer 250'])
 assert.deepEqual(fields.map(field=>String(field.acroField.getWidgets()[0].P())),[0,1,2].map(index=>String(merged.getPage(index).ref)))
 const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
 const labelReader=getDocument({data:Uint8Array.from(downloaded)})
 try {
  const output=await labelReader.promise
  assert.deepEqual(await output.getPageLabels(),['1','2','iii','iv'])
  const [bookmark]=await output.getOutline()
  assert.equal(bookmark.title,'Donor chapter')
  assert.equal(await output.getPageIndex(bookmark.dest[0]),3)
 }
 finally { await labelReader.destroy() }
 const savedRevision=await head()
 assert.notEqual(savedRevision,file.revision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,savedRevision))
 assert.equal(saved.getPageCount(),1)
 assert.equal(saved.getPage(0).getRotation().angle,90)
 assert.deepEqual(saved.getForm().getFields().map(field=>field.getName()),['customer'])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 const output=frame(copy.fileId)
 await expect(output.locator('html')).toHaveAttribute('data-document-loading','ready')
 const imported=output.locator('.pdf-form-layer input[title="customer_2"]')
 await expect(imported).toHaveValue('Customer 270',{timeout:15000})
 await imported.fill('Updated imported value')
 await expect(output.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await output.getByRole('button',{name:'Save',exact:true}).click()
 const copyHead=async()=>(await f.files.openFile(f.alice.token,copy.fileId)).file.revision
 await expect.poll(copyHead,{timeout:18000}).not.toBe(copy.revision)
 const savedCopyBytes=await f.files.readFile(f.alice.token,copy.fileId,await copyHead())
 const savedCopy=await PDFDocument.load(savedCopyBytes)
 assert.deepEqual(fields.map(field=>savedCopy.getForm().getTextField(field.getName()).getText()),['Customer 240','Updated imported value','Customer 250'])
 const text=(await readPdfLeafObjects(savedCopyBytes)).filter(item=>item.type===1).map(item=>item.text).join('|')
 for(const stamp of ['Donor header','1 / 2','2 / 2'])assert.ok(text.includes(stamp),stamp)
 await output.getByRole('button',{name:'View',exact:true}).click()
 await output.getByRole('button',{name:'Outline',exact:true}).click()
 await output.getByRole('treeitem',{name:'Donor chapter',exact:true}).click()
 await expect(output.locator('.tb-page-input')).toHaveValue('4')
 await output.getByRole('button',{name:'Attachments',exact:true}).click()
 for(const [name,content] of [['report.txt','Attachment 240'],['report (2).txt','Attachment 270'],['report (3).txt','Attachment 250']]){
  const entry=output.locator('.pdf-attachment').filter({has:output.getByText(name,{exact:true})})
  const [attachment]=await Promise.all([page.waitForEvent('download'),entry.getByRole('button',{name:'Export',exact:true}).click()])
  assert.equal(attachment.suggestedFilename(),name)
  assert.equal(await readFile(await attachment.path(),'utf8'),content)
 }
 assert.deepEqual(errors,[])

 const standalone=await context.newPage()
 await standalone.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(standalone.locator('html')).toHaveAttribute('data-document-loading','ready')
 await standalone.getByRole('button',{name:'Pages',exact:true}).click()
 const [standalonePicker]=await Promise.all([
  standalone.waitForEvent('filechooser'),
  standalone.getByRole('button',{name:'Merge PDF',exact:true}).click(),
 ])
 const [directDownload]=await Promise.all([
  standalone.waitForEvent('download'),
  standalonePicker.setFiles([inputs[1]]),
 ])
 assert.equal(directDownload.suggestedFilename(),stem+'-merged.pdf')
 assert.deepEqual((await PDFDocument.load(await readFile(await directDownload.path()))).getPages().map(page=>page.getWidth()),[240,270])
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,5)

})

test('native Web PDF saves rotation, drawings, bookmarks and widget deletion together',{skip:!directory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
 const pdf=await PDFDocument.create()
 const p=pdf.addPage([240,300])
 p.drawText('PDF parity fixture')
 pdf.addPage([240,300]).drawText('Second page')
 const field=pdf.getForm().createTextField('old field')
 field.addToPage(p,{x:50,y:95,width:100,height:22})
 const outline=pdf.context.obj({Type:'Outlines',Count:1})
 const root=pdf.context.register(outline)
 const bookmark=pdf.context.register(pdf.context.obj({Title:PDFHexString.fromText('Original bookmark'),Parent:root,Dest:[p.ref,'XYZ',0,240,null]}))
 outline.set(PDFName.of('First'),bookmark)
 outline.set(PDFName.of('Last'),bookmark)
 pdf.catalog.set(PDFName.of('Outlines'),root)
 const original=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,original,'mixed-save.pdf')
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({acceptDownloads:true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:40000})

 const errors=[]
 page.on('pageerror', error=>errors.push(error.message))
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.getByRole('button',{name:'Annotate',exact:true}).click()
 const pen=page.getByRole('button',{name:'Draw',exact:true})
 await pen.click()
 const target=page.locator('.pdf-page').first()
 const box=await target.boundingBox()
 assert.ok(box)
 await page.mouse.move(box.x+40,box.y+65)
 await page.mouse.down()
 await page.mouse.move(box.x+85,box.y+100,{steps:6})
 await page.mouse.up()
 await pen.click()
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Outline',exact:true}).click()
 await page.getByRole('button',{name:'Edit bookmarks',exact:true}).click()
 await page.getByRole('button',{name:'Original bookmark',exact:true}).hover()
 await page.getByRole('button',{name:'Rename bookmark',exact:true}).click()
 const title=page.locator('.pdf-bookmark-row input')
 await title.fill('Updated bookmark')
 await title.press('Enter')
 await page.getByRole('button',{name:'Edit bookmarks',exact:true}).click()
 await page.getByRole('button',{name:'Form Design',exact:true}).click()
 await page.locator('[data-field-id]').first().click()
 await page.locator('.pdf-formdesign-remove').click()
 await page.keyboard.press('Control+s')
 const getRevision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(getRevision,{timeout:25000}).not.toBe(file.revision)
 const firstRevision=await getRevision()
 const firstBytes=await f.files.readFile(f.alice.token,file.fileId,firstRevision)
 const stored=await PDFDocument.load(firstBytes)
 assert.equal(stored.getPage(0).getRotation().angle,90)
 const annots=stored.getPage(0).node.Annots().asArray().map(ref=>stored.context.lookup(ref,PDFDict))
 assert.deepEqual(annots.map(annot=>String(annot.get(PDFName.of('Subtype')))),['/Ink'])
 const savedBookmark=stored.catalog.lookup(PDFName.of('Outlines'),PDFDict).lookup(PDFName.of('First'),PDFDict)
 assert.equal(savedBookmark.lookup(PDFName.of('Title')).decodeText(),'Updated bookmark')
 assert.equal(stored.getForm().getFieldMaybe('old field'),undefined)
 const path=annots[0].lookup(PDFName.of('InkList'),PDFArray).lookup(0,PDFArray).asArray().map(n=>n.asNumber())
 // On the clockwise-rotated page, PDF y increases to the right and x increases down.
 const scale=box.width/300
 for(const [index,x,y] of [[0,40,65],[path.length-2,85,100]]){
  assert.ok(Math.abs(path[index]*scale-y)<2 && Math.abs(path[index+1]*scale-x)<2,
   'Saved stroke endpoints must match the drawn positions on the rotated page')
 }
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Outline',exact:true}).click()
 const currentPage=page.locator('.tb-page-input')
 await currentPage.fill('2')
 await currentPage.press('Enter')
 await page.getByRole('treeitem',{name:'Updated bookmark',exact:true}).click()
 await expect(currentPage).toHaveValue('1')
 await page.getByRole('button',{name:'Pages',exact:true}).click()
 await page.getByRole('button',{name:'Rotate left',exact:true}).click()
 await page.keyboard.press('Control+s')
 await expect.poll(getRevision,{timeout:25000}).not.toBe(firstRevision)
 const reopened=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await getRevision()))
 assert.deepEqual(reopened.getPages().map(page=>page.getRotation().angle),[0,0])
 const remaining=reopened.getPage(0).node.Annots().asArray().map(ref=>reopened.context.lookup(ref,PDFDict))
 assert.deepEqual(remaining.map(annot=>String(annot.get(PDFName.of('Subtype')))),['/Ink'])
 assert.deepEqual(remaining[0].lookup(PDFName.of('InkList'),PDFArray).lookup(0,PDFArray).asArray().map(n=>n.asNumber()),path)
 assert.equal(reopened.getForm().getFieldMaybe('old field'),undefined)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,firstRevision),firstBytes)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 assert.deepEqual(errors,[])
})

test('web PDF text editing embeds the selected font after reopening the file',{skip:!directory,timeout:90000},async t=>{
 const origin='http://localhost:4263',f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const doc=await PDFDocument.create()
 doc.addPage([400,300]).drawText('Invoice number',{x:32,y:140,size:16})
 const original=Buffer.from(await doc.save()),{file}=await importFile(f,f.alice.token,original,'invoice.pdf')
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory:directory})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4263,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-pdf/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await page.getByRole('button',{name:'Edit text',exact:true}).click()
 await page.locator('.textLayer span').filter({hasText:/^Invoice number$/}).first().click({modifiers:['Alt']})
 const draft=page.locator('.pdf-textedit-input')
 await draft.fill('Invoice 42')
 await draft.press('End')
 const font=page.locator('.pdf-textedit-fontsel button').first()
 await expect(font).toBeVisible()
 await font.click()
 await page.getByRole('option',{name:'Courier New',exact:true}).click()
 await draft.press('Control+Enter')
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await page.keyboard.press('Control+s')
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:25000}).not.toBe(file.revision)
 await page.reload()
 await expect(page.locator('.textLayer span').filter({hasText:'Invoice 42'}).first()).toBeAttached()
 const leaves=await readPdfLeafObjects(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.match(leaves.find(item=>item.text==='Invoice 42')?.font??'',/Courier|LiberationMono/i)
 await page.getByRole('button',{name:'Insert text',exact:true}).click()
 const modal=page.locator('.pdf-modal'),input=modal.locator('textarea'),confirm=modal.locator('.primary')
 await input.fill('Missing '+String.fromCodePoint(0x10ffff))
 await confirm.click()
 await expect(page.getByText(/No installed font can draw this text/)).toBeVisible()
 await expect(input).toHaveValue('Missing '+String.fromCodePoint(0x10ffff))
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','false')
 let release
 const hold=new Promise(resolve=>{release=resolve})
 const delayed=Promise.withResolvers()
 await page.route('**/font-coverage/query',async route=>{
  const result=await route.fetch()
  delayed.resolve()
  await hold
  await route.fulfill({response:result})
 },{times:1})
 await input.fill('Cancelled draft')
 const returned=page.waitForResponse(response=>response.url().endsWith('/font-coverage/query'))
 await confirm.click()
 await delayed.promise
 await modal.getByRole('button',{name:'Cancel',exact:true}).click()
 release()
 await returned
 await page.getByRole('button',{name:'Insert text',exact:true}).click()
 await expect(input).toHaveValue('')
 await input.fill('Paid')
 const checked=page.waitForResponse(response=>response.url().endsWith('/font-coverage/query'))
 await confirm.click()
 assert.equal((await checked).request().postDataJSON().glyphs,'Padi')
 const placement=page.locator('.pdf-page.pdf-inserting-text').first()
 await placement.click({position:{x:100,y:100}})
 await expect(page.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const editedRevision=await head()
 await page.keyboard.press('Control+s')
 await expect.poll(head,{timeout:25000}).not.toBe(editedRevision)
 const updated=await readPdfLeafObjects(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.ok(updated.some(item=>item.text==='Paid'))
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})
