import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import JSZip from 'jszip'
import { PNG } from 'pngjs'
import officeCrypto from 'officecrypto-tool'
import { PDFDocument } from 'pdf-lib'
import { fileFixture, docxBytes, importFile } from '../helpers/files.mjs'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import { password } from '../helpers/identity.mjs'
import {accountAction,settingsTab} from '../helpers/workspace-ui.mjs'
import { phaseDiagnostics, observeFirstRequest } from '../helpers/phase-diagnostics.mjs'
import { withInputDiagnostics } from '../helpers/input-diagnostics.mjs'
import { holdFirstResponseEnd } from '../helpers/delayed-http-response.mjs'
import { hashProtectionPassword, parseDocx, saveDocx } from '../../../../packages/docx-engine/src/index.ts'

const docsDirectory = process.env.DYOFFICE_TEST_NATIVE_DOCS_DIST ?? fileURLToPath(new URL('../../dist-docs/',import.meta.url))
async function fixture(t, {beforeCleanup = () => {}, beforeHttpRequest = () => {}, assistantChannels = false, localShellDirectory, autoSave = false, wordCollaboration} = {}) {
  const directory = await mkdtemp(join(tmpdir(),'dyoffice-native-docs-'))
  let f, browser, server
  t.after(async () => {
    beforeCleanup()
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await f?.app.close()
    await rm(directory,{ recursive: true,force: true })
  })
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost'],{ stdio: 'pipe' })
  // HTTP-only persistence fixture: no WebSocket upgrade is attached. A reconnect
  // notice is expected and must not replace the independent save-state assertions.
  server = createServer({ key: await readFile(join(directory,'key.pem')),cert: await readFile(join(directory,'cert.pem')) },(req,res) => {
    beforeHttpRequest(req,res)
    f.app.routing(req,res)
  })
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  const origin = `https://127.0.0.1:${server.address().port}`
  f = await fileFixture(t,{ origin,nativeDocsDirectory: docsDirectory,localShellDirectory,assistantChannels,wordCollaboration })
  await f.preferences.update(f.alice.token,{ language: 'en',autoSave,showAssistant: false })
  const zip = await JSZip.loadAsync(await docxBytes())
  zip.file('customXml/dyoffice-preserve.xml','<probe>Untouched custom part</probe>')
  const original = await zip.generateAsync({ type: 'nodebuffer' }), opened = await importFile(f,f.alice.token,original,'native-roundtrip.docx')
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ ignoreHTTPSErrors: true,viewport: { width: 1440,height: 1100 } }), page = await context.newPage()
  await page.goto(origin + '/')
  const status = await page.evaluate(async password => {
    const challenge = await (await fetch('/api/v1/auth/csrf')).json()
    return (await fetch('/api/v1/auth/login',{ method: 'POST',headers: { 'content-type': 'application/json','x-csrf-token': challenge.csrfToken },body: JSON.stringify({ username: 'alice',password }) })).status
  },password)
  assert.equal(status,200)
  return { ...f, original, opened, browser, context, page, origin }
}

// Do not treat a reconnect banner or an HTTP commit as proof of a clean native model.
async function expectCleanPersistence(page) {
  const status=page.locator('.dyoffice-docs-persistence-state')
  try {
    await expect(status).toHaveText('Editing')
    await expect(status).toHaveAttribute('data-dirty','false')
  } catch (error) {
    // Bounded state-only diagnostics: no document text, identities, URLs or tokens.
    console.error('native-save-state',JSON.stringify({
      outcome:await status.getAttribute('data-native-save'),
      reasons:await status.getAttribute('data-incomplete-reasons'),
      dirty:await status.getAttribute('data-dirty'),
      notification:await page.locator('.dyoffice-docs-notification-state').count()>0,
    }))
    throw error
  }
}

test('Word preserves character spacing on edited text and the surrounding original paragraphs',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const archive=await JSZip.loadAsync(f.original)
 const documentPath='word/document.xml'
 const originalXml=await archive.file(documentPath).async('string')
 const spacing='<w:spacing w:val="32"/>'
 const neighbor=text=>`<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>${text}</w:t></w:r></w:p>`
 const before=neighbor('Previous paragraph'),after=neighbor('Following paragraph')
 const target=`<w:p><w:r><w:rPr>${spacing}</w:rPr><w:t>Budget estimate</w:t></w:r></w:p>`
 archive.file(documentPath,originalXml.replace('<w:body>','<w:body>'+before+target+after))
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Character spacing.docx')
 await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 const paragraph=editor.getByText('Budget estimate',{exact:true})
 await expect(paragraph).toBeVisible({timeout:30000})
 await paragraph.click()
 await page.keyboard.press('Home')
 for(let offset=0;offset<'Budget '.length;offset++) await page.keyboard.press('ArrowRight')
 await page.keyboard.insertText('cost ')
 const edited='Budget cost estimate'
 await expect(editor).toContainText(edited)
 await page.keyboard.press('ControlOrMeta+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(revision,{timeout:30000}).not.toBe(file.revision)
 const saved=await f.files.readFile(f.alice.token,file.fileId,await revision())
 const reopened=await parseDocx(saved)
 const block=reopened.blocks.find(block=>block.runs?.map(run=>run.text).join('')===edited)
 assert.ok(block?.runs?.length)
 for(const run of block.runs) assert.ok(run.rawRPr?.includes(spacing),JSON.stringify(run))
 const result=await JSZip.loadAsync(saved)
 const xml=await result.file(documentPath).async('string')
 assert.ok(xml.includes(before))
 assert.ok(xml.includes(after))
 for(const part of ['word/styles.xml','word/settings.xml','word/_rels/document.xml.rels','customXml/dyoffice-preserve.xml']){
  assert.deepEqual(await result.file(part).async('nodebuffer'),await archive.file(part).async('nodebuffer'),part)
 }
 await page.reload()
 await expect(editor).toContainText(edited,{timeout:30000})
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('Word pastes HTML character spacing from the browser clipboard into a saved DOCX',{timeout:90000},async t=>{
 const f=await fixture(t),{page,context,origin}=f,file=f.opened.file
 await context.grantPermissions(['clipboard-read','clipboard-write'],{origin})
 await page.goto(origin+'/native-docx/?fileId='+file.fileId)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await expect(editor).toBeVisible({timeout:30000})
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 const pieces=[['Wide target',144],['Tight target',-30],['Normal target',0],
  ['Relative target',30,24],['Larger child',30,48],['Condensed child',-36,36]]
 await page.evaluate(async()=>{
  const html='<p style="letter-spacing:0.1in">Wide target<span style="letter-spacing:-2px">Tight target</span>'+
   '<span style="letter-spacing:normal">Normal target</span>'+
   '<span style="font-size:16px;letter-spacing:.125em">Relative target'+
   '<span style="font-size:200%">Larger child</span>'+
   '<span style="font-size:1.5em;letter-spacing:-.1em">Condensed child</span></span></p>'
  await navigator.clipboard.write([new ClipboardItem({'text/html':new Blob([html],{type:'text/html'})})])
 })
 await page.keyboard.press('ControlOrMeta+v')
 const pasted=pieces.map(([text])=>text).join('')
 await expect(editor).toContainText(pasted)
 await page.keyboard.press('ControlOrMeta+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(revision,{timeout:30000}).not.toBe(file.revision)
 const bytes=await f.files.readFile(f.alice.token,file.fileId,await revision())
 const saved=await parseDocx(bytes)
 const runs=saved.blocks.flatMap(block=>block.runs??[])
 for(const [text,spacing,size] of pieces){
  const run=runs.find(run=>run.text.includes(text))
  assert.ok(run,text)
  assert.equal(run.charSpacingTwips,spacing,text)
  if(size!==undefined)assert.equal(run.sizeHalfPoints,size,text)
 }
 await page.reload()
 await expect(editor).toContainText(pasted,{timeout:30000})
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
})

test('native Word Save As creates a workspace copy of the unsaved draft without AI', { timeout: 90_000 }, async t => {
  const f=await fixture(t), {page}=f, file=f.opened.file
  const marker='Manual Save As draft'
  const workspace=createWorkspaceService(f.transactions)
  const parent=await workspace.createFolder(f.alice.token,{name:'Reports',parentId:null})
  const folder=await workspace.createFolder(f.alice.token,{name:'Current',parentId:parent.id})
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor).toBeVisible({timeout:30000})
  await editor.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.insertText(marker)
  await page.keyboard.press('Enter')
  const persistence=page.locator('.dyoffice-docs-persistence-state')
  await expect(persistence).toHaveAttribute('data-dirty','true')
  await page.getByRole('button',{name:'File',exact:true}).click()
  const saveAs=page.locator('.file-menu').getByRole('button',{name:/^Save As/})
  await expect(saveAs).toBeEnabled()
  await saveAs.click()
  const confirmation=page.getByRole('dialog',{name:'Save a copy to your workspace'})
  const input=confirmation.getByRole('textbox',{name:'File name'})
  await expect(input).toHaveValue('native-roundtrip.docx')
  const location=confirmation.getByRole('combobox',{name:'Folder',exact:true})
  await expect(location).toBeEnabled()
  await expect(location).toHaveValue('')
  await confirmation.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(confirmation).toHaveCount(0)
  assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
  await page.route('**/api/v1/uploads/*/content',async route=>{
    const response=await route.fetch()
    assert.ok(response.ok())
    await route.fulfill({response,json:{...await response.json(),sha256:'0'.repeat(64)}})
  },{times:1})
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await input.fill('Unverified copy')
  await confirmation.getByRole('button',{name:'Save copy',exact:true}).click()
  await expect(page.getByText('Could not save the copy. The source document and its unsaved changes are still intact.',{exact:true})).toBeVisible()
  assert.deepEqual((await f.files.listFiles(f.alice.token)).files.map(item=>item.id),[file.fileId])
  await workspace.moveFile(f.alice.token,file.fileId,{folderId:folder.id})
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await expect(location).toHaveValue(folder.id)
  await input.fill('Manual copy')
  await confirmation.getByRole('button',{name:'Save copy',exact:true}).click()
  await expect.poll(async()=>(await f.files.listFiles(f.alice.token)).files.length).toBe(2)
  const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Manual copy.docx')
  assert.ok(copy)
  assert.ok((await workspace.listFiles(f.alice.token,{folderId:folder.id})).files.some(item=>item.id===copy.id))
  const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,copy.id,copy.revision))
  assert.ok((await archive.file('word/document.xml').async('string')).replace(/<[^>]+>/g,'').includes(marker))
  assert.equal(await archive.file('customXml/dyoffice-preserve.xml').async('string'),'<probe>Untouched custom part</probe>')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
  await expect(persistence).toHaveAttribute('data-dirty','true')
})

test('Word Save As refreshes the workspace list and the copy reopens with the unsaved text',{timeout:90000},async t=>{
 const {page,origin,opened,files,alice}=await fixture(t,{localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell/',import.meta.url))})
 await page.goto(origin)
 await page.getByRole('treeitem',{name:/My files|个人文件/i}).first().click()
 const source='native-roundtrip.docx',name='Board report.docx',marker='Draft for the board'
 await page.locator('.recent-row').getByText(source,{exact:true}).click()
 const frame=page.frameLocator('iframe[data-document-id="'+opened.file.fileId+'"]')
 const editor=frame.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await expect(editor).toBeVisible({timeout:30000})
 const renamed='Revised minutes.docx'
 await page.getByRole('tab',{name:source,exact:true}).dblclick()
 const rename=page.locator('.tab-rename-input')
 await rename.fill('Revised minutes')
 await rename.press('Enter')
 await expect(page.getByRole('tab',{name:renamed,exact:true})).toBeVisible()
 await editor.click({timeout:30000})
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 async function openSaveAs(){
  await frame.getByRole('button',{name:'File',exact:true}).click()
  await frame.locator('.file-menu').getByRole('button',{name:/^Save As/}).click()
 }
 await openSaveAs()
 const dialog=frame.getByRole('dialog',{name:/^(Save a copy to your workspace|Download a copy)$/})
 const filename=dialog.getByRole('textbox',{name:'File name'})
 await expect(filename).toHaveValue(renamed)
 const format=dialog.getByRole('combobox',{name:'File format',exact:true})
 await format.selectOption('html')
 await expect(filename).toHaveValue('Revised minutes.html')
 const [html]=await Promise.all([page.waitForEvent('download'),dialog.getByRole('button',{name:'Download copy',exact:true}).click()])
 assert.equal(html.suggestedFilename(),'Revised minutes.html')
 assert.ok((await readFile(await html.path(),'utf8')).includes(marker))
 await openSaveAs()
 await expect(filename).toHaveValue(renamed)
 await filename.fill(name)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(frame.getByText('Saved copy: '+name,{exact:true})).toBeVisible()
 await expect(page.getByRole('tab',{name:renamed,exact:true})).toHaveAttribute('aria-selected','true')
 const row=page.locator('.recent-row').getByText(name,{exact:true})
 await expect(row).toBeAttached()
 await page.getByRole('tab',{name:'首页',exact:true}).click()
 await row.click()
 const copy=(await files.listFiles(alice.token)).files.find(item=>item.name===name)
 const saved=await JSZip.loadAsync(await files.readFile(alice.token,copy.id,copy.revision))
 assert.ok((await saved.file('word/document.xml').async('string')).includes(marker))
 await expect(page.frameLocator('iframe[data-document-id="'+copy.id+'"]').locator('.tiptap.doc-page').first()).toContainText(marker,{timeout:30000})
 assert.equal((await files.openFile(alice.token,opened.file.fileId)).file.revision,opened.file.revision)
})

test('native Word Save As downloads named HTML and Markdown from the unsaved draft',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f,file=f.opened.file,marker='Text only present in the unsaved draft'
 await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await expect(editor).toBeVisible({timeout:30000})
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 await page.keyboard.press('Enter')
 const dialog=page.getByRole('dialog',{name:/^(Save a copy to your workspace|Download a copy)$/})
 const htmlName='a'.repeat(179)+'📈季度草稿'
 const markdownName='季'.repeat(82)+'📈ab'
 for(const [format,name] of [['html',htmlName],['md',markdownName]]){
  await page.keyboard.press('ControlOrMeta+Shift+s')
  await dialog.getByRole('combobox',{name:'File format',exact:true}).selectOption(format,{timeout:5000})
  await expect(dialog.getByRole('combobox',{name:'Folder',exact:true})).toBeHidden()
  await dialog.getByRole('textbox',{name:'File name'}).fill(name)
  const entry=page.waitForEvent('download')
  await dialog.getByRole('button',{name:'Download copy',exact:true}).click()
  const download=await entry
  assert.equal(download.suggestedFilename(),name+'.'+format)
  assert.match(await readFile(await download.path(),'utf8'),new RegExp(marker))
 }
 const originalTitle=await page.title()
 await page.evaluate(()=>{
  window.print=()=>{
   document.documentElement.dataset.printTitle=document.title
   window.dispatchEvent(new Event('beforeprint'))
  }
 })
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await dialog.getByRole('combobox',{name:'File format',exact:true}).selectOption('pdf')
 const savePdf=page.getByRole('dialog',{name:'Save as PDF',exact:true})
 await expect(savePdf.getByRole('combobox',{name:'Folder',exact:true})).toBeHidden()
 await savePdf.getByRole('textbox',{name:'File name'}).fill(htmlName)
 await savePdf.getByRole('button',{name:'Open print dialog',exact:true}).click()
 await expect(page.locator('html')).toHaveAttribute('data-print-title',htmlName,{timeout:25000})
 try{
  const bytes=await page.pdf({preferCSSPageSize:true,printBackground:true})
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:Uint8Array.from(bytes)})
  try{
   const pdf=await task.promise
   assert.equal((await pdf.getMetadata()).info.Title,htmlName)
   assert.match((await (await pdf.getPage(1)).getTextContent()).items.map(item=>item.str??'').join(' '),new RegExp(marker))
  }finally{await task.destroy()}
 }finally{await page.evaluate(()=>window.dispatchEvent(new Event('afterprint')))}
 await expect(page.locator('style[data-docs-print-paper]')).toHaveCount(0)
 await expect.poll(()=>page.title()).toBe(originalTitle)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
})

test('native Word Save As keeps the original password on a protected draft copy',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f,secret='文档复制 password',ciphertext=Buffer.from(officeCrypto.encrypt(f.original,{password:secret}))
 const stage=await f.files.stageUpload(f.alice.token,{name:'locked-source.docx',size:ciphertext.length})
 await f.files.receiveUpload(f.alice.token,stage.uploadId,ciphertext,{password:secret,format:'docx'})
 const {file}=await f.files.finishUpload(f.alice.token,stage.uploadId)
 const openUrl=id=>f.origin+'/native-docx/?fileId='+id
 const workspace=createWorkspaceService(f.transactions)
 const archiveFolder=await workspace.createFolder(f.alice.token,{name:'Archive',parentId:null})
 await page.goto(openUrl(file.fileId))
 const passwordDialog=page.getByRole('dialog').filter({hasText:'Open password-protected document'})
 const unlock=async value=>{
  await passwordDialog.getByLabel('Password',{exact:true}).fill(value)
  await passwordDialog.getByRole('button',{name:'Open',exact:true}).click()
 }
 await unlock(secret)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first(),marker='Unsaved encrypted copy from Chromium'
 await expect(editor).toBeVisible({timeout:25000})
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 await page.keyboard.press('Enter')
 const persistence=page.locator('.dyoffice-docs-persistence-state')
 await expect(persistence).toHaveAttribute('data-dirty','true')
 await page.getByRole('button',{name:'File',exact:true}).click()
 const saveAs=page.locator('.file-menu').getByRole('button',{name:/^Save As/})
 await expect(saveAs).toBeEnabled()
 await saveAs.click()
 const confirm=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 await expect(confirm.getByRole('combobox',{name:'File format',exact:true})).toHaveCount(0)
 await confirm.getByRole('textbox',{name:'File name'}).fill('Protected draft copy')
 await confirm.getByRole('combobox',{name:'Folder',exact:true}).selectOption(archiveFolder.id)
 const finishes=[]
 await page.route('**/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(finishes.length===2){
   const response=await route.fetch()
   const body=await response.json()
   return route.fulfill({response,json:{...body,file:{...body.file,sha256:'0'.repeat(64)}}})
  }
  if(finishes.length!==1)return route.continue()
  const result=await route.fetch()
  assert.equal(result.status(),200)
  await route.abort()
 })
 await confirm.getByRole('button',{name:'Save copy',exact:true}).click()
 const retry=page.getByRole('button',{name:'Confirm copy save',exact:true})
 await expect(retry).toBeVisible({timeout:20000})
 const tryClosing=async()=>{
  const response=page.waitForEvent('dialog',{timeout:5000}).then(async prompt=>{await prompt.dismiss();return [prompt.type(),prompt.message()]})
  const [dialog,canClose]=await Promise.all([response,page.evaluate(()=>window.dyofficeEditorCanClose())])
  assert.equal(canClose,false)
  return dialog
 }
 assert.deepEqual(await tryClosing(),['alert','An operation in “locked-source.docx” is in progress or awaiting confirmation. Check its status before closing.'])
 assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),false)
 await page.getByRole('button',{name:'File',exact:true}).click()
 await expect(saveAs).toBeDisabled()
 await page.keyboard.press('Escape')
 await retry.click()
 await expect.poll(()=>finishes.length).toBe(2)
 await expect(retry).toBeEnabled()
 await retry.click()
 await expect(page.getByText('Saved copy: Protected draft copy.docx',{exact:true})).toBeVisible()
 assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),true)
 assert.deepEqual(await tryClosing(),['confirm','Save changes to “locked-source.docx” before closing? Cancel to keep this tab open.'])
 assert.equal(finishes.length,3)
 assert.equal(new Set(finishes).size,1)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,3)
 const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Protected draft copy.docx')
 assert.ok(copy)
 assert.ok((await workspace.listFiles(f.alice.token,{folderId:archiveFolder.id})).files.some(item=>item.id===copy.id))
 const opened=await f.files.openFile(f.alice.token,copy.id)
 assert.equal(opened.documentPasswordProtected,true)
 const sealed=await f.files.readFile(f.alice.token,copy.id,copy.revision)
 const archive=await JSZip.loadAsync(await officeCrypto.decrypt(sealed,{password:secret}))
 assert.match(await archive.file('word/document.xml').async('string'),new RegExp(marker))
 assert.equal(await archive.file('customXml/dyoffice-preserve.xml').async('string'),'<probe>Untouched custom part</probe>')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),ciphertext)
 await expect(persistence).toHaveAttribute('data-dirty','true')
 const copyPage=await page.context().newPage()
 await copyPage.goto(openUrl(copy.id))
 const dialog=copyPage.getByRole('dialog').filter({hasText:'Open password-protected document'})
 await dialog.getByLabel('Password',{exact:true}).fill('wrong')
 await dialog.getByRole('button',{name:'Open',exact:true}).click()
 await expect(dialog).toContainText('The document password is incorrect.')
 await dialog.getByLabel('Password',{exact:true}).fill(secret)
 await dialog.getByRole('button',{name:'Open',exact:true}).click()
 await expect(copyPage.locator('.tiptap.doc-page').first()).toContainText(marker,{timeout:20000})
})

test('native Word follows workspace autosave changes while its document stays open',{timeout:90000},async t=>{
 const localShellDirectory=fileURLToPath(new URL('../../dist-local-shell/',import.meta.url))
 const f=await fixture(t,{autoSave:true,localShellDirectory}),{page,context}=f,file=f.opened.file
 const embedded=(await importFile(f,f.alice.token,f.original,'embedded-autosave.docx')).file
 const shell=await context.newPage()
 await shell.goto(f.origin+'/?entry=autosave#/file/'+embedded.fileId)
 const embeddedToggle=shell.frameLocator(`iframe[data-document-id="${embedded.fileId}"]`).locator('.autosave-toggle input')
 await expect(embeddedToggle).toBeChecked({timeout:30000})
 await shell.locator('.tab-home').click()
 await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
 const toggle=page.locator('.autosave-toggle input')
 await expect(toggle).toBeChecked()
 await page.locator('.autosave-toggle').click()
 await expect(toggle).not.toBeChecked()
 const updateDefault=async on=>{
  await accountAction(shell,'个人设置')
  const settings=shell.getByRole('dialog',{name:'个人设置',exact:true})
  await settingsTab(settings,'通用偏好')
  const pref=settings.getByRole('switch',{name:'自动保存',exact:true})
  await expect(pref).toBeEnabled()
  if(await pref.isChecked()!==on)await settings.locator('label').filter({hasText:/^自动保存$/}).click()
  const [saved]=await Promise.all([shell.waitForResponse(r=>r.url().endsWith('/preferences')&&r.request().method()==='PUT'),
   settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()])
  assert.equal(saved.status(),200)
  await expect(settings.getByRole('tabpanel',{name:'通用偏好',exact:true}).locator('.personal-page-save-state')).toHaveText('个人偏好已保存')
  await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
  await expect(settings).toBeHidden()
 }
 await updateDefault(false)
 await expect(toggle).not.toBeChecked()
 await expect(embeddedToggle).not.toBeChecked()
 await updateDefault(true)
 await expect(toggle).toBeChecked()
 await expect(embeddedToggle).toBeChecked()

 const marker='Live workspace autosave'
 await page.bringToFront()
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 const [committed]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/commits')&&r.ok()),
  page.evaluate(()=>window.dispatchEvent(new Event('blur')))])
 assert.equal(committed.status(),200)
 await expectCleanPersistence(page)
 const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
 assert.notEqual(saved.revision,file.revision)
 const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,saved.revision))
 assert.match(await archive.file('word/document.xml').async('string'),new RegExp(marker))
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
})

test('native Word can copy a protected document after autosave advances the source in the naming dialog',{timeout:90000},async t=>{
 const f=await fixture(t,{autoSave:true}),{page}=f,secret='autosave protected'
 const ciphertext=Buffer.from(officeCrypto.encrypt(f.original,{password:secret}))
 const stage=await f.files.stageUpload(f.alice.token,{name:'autosave-locked.docx',size:ciphertext.length})
 await f.files.receiveUpload(f.alice.token,stage.uploadId,ciphertext,{password:secret,format:'docx'})
 const {file}=await f.files.finishUpload(f.alice.token,stage.uploadId)
 await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
 const passwordDialog=page.getByRole('dialog').filter({hasText:'Open password-protected document'})
 await passwordDialog.getByLabel('Password',{exact:true}).fill(secret)
 await passwordDialog.getByRole('button',{name:'Open',exact:true}).click()
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first(),marker='Saved while naming the copy'
 await expect(editor).toBeVisible({timeout:25000})
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 await page.keyboard.press('Enter')
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const confirmation=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 await expect(confirmation).toBeVisible()
 const commit=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/commits')&&response.status()===200,{timeout:20000})
 await page.evaluate(()=>window.dispatchEvent(new Event('blur')))
 await commit
 const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
 assert.notEqual(saved.revision,file.revision)
 await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','false')
 await confirmation.getByRole('textbox',{name:'File name'}).fill('Copy after autosave')
 await confirmation.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(page.getByText('Saved copy: Copy after autosave.docx',{exact:true})).toBeVisible({timeout:20000})
 const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Copy after autosave.docx')
 assert.ok(copy)
 const sealed=await f.files.readFile(f.alice.token,copy.id,copy.revision)
 const archive=await JSZip.loadAsync(await officeCrypto.decrypt(sealed,{password:secret}))
 assert.match(await archive.file('word/document.xml').async('string'),new RegExp(marker))
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,saved.revision)
})

test('Word Protect Document saves and rotates the open password, then removes it',{timeout:160000},async t=>{
 const f=await fixture(t,{wordCollaboration:true,autoSave:true}),{page}=f,file=f.opened.file
 const address=f.origin+'/native-docx/?fileId='+file.fileId
 await page.goto(address)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await expect(editor).toBeVisible({timeout:25000})
 const requestSave=async()=>{
  const committed=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/commits')&&response.ok(),{timeout:25000})
  await page.keyboard.press('ControlOrMeta+s')
  await committed
  await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','false',{timeout:25000})
  await expect(editor).toBeVisible({timeout:20000})
  return (await getHead()).file.revision
 }
 const changePassword=async value=>{
  const protectDocument=page.getByRole('button',{name:'Protect Document',exact:true})
  if(!await protectDocument.isVisible())await page.getByRole('button',{name:'Review',exact:true}).click()
  await protectDocument.click()
  const protect=page.locator('.protect-dialog')
  await protect.locator('label.fld').filter({hasText:'Password to open this document'}).locator('input').fill(value)
  await protect.locator('label.fld').filter({hasText:'Confirm password'}).first().locator('input').fill(value)
  await protect.getByRole('button',{name:'OK',exact:true}).click()
  await expect(protect).toHaveCount(0)
  await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
 }
 const first='  文档 first 🔑 ',second='rotated password',marker='Saved with the Word protection dialog'
 const getHead=()=>f.files.openFile(f.alice.token,file.fileId)
 const read=r=>f.files.readFile(f.alice.token,file.fileId,r)
 let passwordUploads=0
 page.on('request',request=>{if(new URL(request.url()).pathname.endsWith('/docx/password/uploads'))passwordUploads++})
 const copyWithPassword=async(label,secret,sourceRevision)=>{
  const priorUploads=passwordUploads
  await page.getByRole('button',{name:'File',exact:true}).click()
  const saveAs=page.locator('.file-menu').getByRole('button',{name:/^Save As/})
  await expect(saveAs).toBeEnabled()
  await saveAs.click()
  const confirm=page.getByRole('dialog',{name:'Save a copy to your workspace'})
  await confirm.getByRole('textbox',{name:'File name'}).fill(label)
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')))
  await confirm.getByRole('button',{name:'Save copy',exact:true}).click()
  await expect(page.getByText('Saved copy: '+label+'.docx',{exact:true})).toBeVisible({timeout:20000})
  const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name===label+'.docx')
  assert.ok(copy)
  const copyHead=await f.files.openFile(f.alice.token,copy.id)
  assert.equal(copyHead.documentPasswordProtected,secret?true:undefined)
  const bytes=await f.files.readFile(f.alice.token,copy.id,copy.revision)
  const archive=await JSZip.loadAsync(secret?await officeCrypto.decrypt(bytes,{password:secret}):bytes)
  assert.match(await archive.file('word/document.xml').async('string'),new RegExp(marker))
  assert.equal(passwordUploads,priorUploads)
  assert.equal((await getHead()).file.revision,sourceRevision)
  await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
 }

 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 await page.keyboard.press('Enter')
 await changePassword(first)
 await copyWithPassword('New password copy',first,file.revision)
 assert.equal((await getHead()).file.revision,file.revision)
 let releaseRenew,notifyRenew
 const holdRenew=new Promise(resolve=>{releaseRenew=resolve})
 const renewStarted=new Promise(resolve=>{notifyRenew=resolve})
 await page.route('**/lease/renew',async route=>{
  if(!route.request().postDataJSON().docxUnlockId){
   notifyRenew()
   await holdRenew
  }
  await route.continue()
 })
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
 let protectedRevision
 try{
  await renewStarted
  protectedRevision=await requestSave()
 }catch(error){releaseRenew();throw error}
 const denied=page.waitForResponse(response=>response.url().endsWith('/lease/renew')&&response.status()===423,{timeout:10000})
 releaseRenew()
 await denied
 await page.unroute('**/lease/renew')
 await expect(editor).toBeVisible()
 assert.notEqual(protectedRevision,file.revision)
 const protectedBytes=await read(protectedRevision)
 assert.equal((await getHead()).documentPasswordProtected,true)
 const firstArchive=await JSZip.loadAsync(await officeCrypto.decrypt(protectedBytes,{password:first}))
 assert.match(await firstArchive.file('word/document.xml').async('string'),new RegExp(marker))
 await changePassword(second)
 await copyWithPassword('Rotated password copy',second,protectedRevision)
 const changedRevision=await requestSave()
 const rotatedBytes=await read(changedRevision)
 await assert.rejects(officeCrypto.decrypt(rotatedBytes,{password:first}))
 const secondArchive=await JSZip.loadAsync(await officeCrypto.decrypt(rotatedBytes,{password:second}))
 assert.match(await secondArchive.file('word/document.xml').async('string'),new RegExp(marker))
 await changePassword('')
 await copyWithPassword('Plain copy',null,changedRevision)
 const clearedRevision=await requestSave()
 await page.getByRole('button',{name:'File',exact:true}).click()
 await expect(page.getByRole('button',{name:'Download unsaved draft copy',exact:true})).toBeEnabled()
 await page.keyboard.press('Escape')
 assert.equal((await getHead()).documentPasswordProtected,undefined)
 const archive=await JSZip.loadAsync(await read(clearedRevision))
 assert.match(await archive.file('word/document.xml').async('string'),new RegExp(marker))
 assert.deepEqual(await read(file.revision),f.original)
 assert.deepEqual(await read(protectedRevision),protectedBytes)
 assert.deepEqual(await read(changedRevision),rotatedBytes)
 const peer=await page.context().newPage()
 await peer.goto(address)
 const peerBody=peer.locator('.tiptap.doc-page[contenteditable="true"]').first(),peerMarker='Peer collaborator after password removal'
 await expect(peerBody).toContainText(marker,{timeout:20000})
 await peerBody.click()
 await peer.keyboard.press('ControlOrMeta+Home')
 await peer.keyboard.insertText(peerMarker)
 await peer.keyboard.press('Enter')
 await expect(editor).toContainText(peerMarker,{timeout:20000})
 await expect.poll(async()=>(await getHead()).file.revision,{timeout:20000}).not.toBe(clearedRevision)
 const collaborated=await JSZip.loadAsync(await read((await getHead()).file.revision))
 assert.match(await collaborated.file('word/document.xml').async('string'),new RegExp(peerMarker))
 await peer.close()
 await page.reload()
 await expect(editor).toContainText(peerMarker,{timeout:25000})
})

test('workspace imports encrypted DOCX with one password, saves encrypted edits and reopens',{timeout:150000},async t=>{
 const shellDirectory=process.env.DYOFFICE_TEST_WORKSPACE_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell/',import.meta.url))
 const f=await fixture(t,{localShellDirectory:shellDirectory}),{page}=f
 const recoveryStem='CON.'+'报'.repeat(75)+'📈'
 const name=recoveryStem+'季度末.docx',secret='  文档 🔑 ',encrypted=Buffer.from(officeCrypto.encrypt(f.original,{password:secret}))
 const opens=[]
 page.on('request',request=>{
  const route=new URL(request.url()).pathname
  if(route.endsWith('/docx/unlock')||route.endsWith('/docx/import-unlock'))opens.push(route.split('/').at(-1))
 })
 await f.preferences.update(f.alice.token,{language:'zh'})
 await page.goto(f.origin)
 await page.getByRole('button',{name:/^打开本地文件/}).click()
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 await upload.locator('input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer:encrypted})
 await upload.getByRole('button',{name:'开始上传（1）'}).click()
 const importPassword=upload.getByLabel(`输入 ${name} 的文档密码`)
 await importPassword.fill('wrong')
 const rejectedUpload=page.waitForResponse(response=>response.request().method()==='PUT'&&new URL(response.url()).pathname.endsWith('/content'),{timeout:20000})
 await upload.getByRole('button',{name:'确认密码'}).click()
 assert.equal((await rejectedUpload).status(),422)
 await expect(upload.getByRole('alert')).toContainText('文档密码错误',{timeout:15000})
 assert.equal((await f.files.listFiles(f.alice.token)).files.filter(file=>file.name===name).length,0)
 await importPassword.fill(secret)
 await importPassword.press('Enter')
 await expect(upload).toContainText('已上传并打开',{timeout:25000})
 await upload.getByRole('button',{name:'完成',exact:true}).click()

 const frame=page.frameLocator(`iframe[title="${name}"]`),dialog=frame.getByRole('dialog').filter({hasText:'打开受密码保护的文档'})
 await expect(frame.locator('.tiptap.doc-page').first()).toContainText('A filler 1',{timeout:25000})
 await expect(dialog).toHaveCount(0)
 assert.deepEqual(opens,['import-unlock'])
 const [entry]=(await f.files.listFiles(f.alice.token)).files.filter(file=>file.name===name)
 const original=await f.files.openFile(f.alice.token,entry.id)
 const editor=frame.locator('.tiptap.doc-page[contenteditable="true"]').first(),marker='Protected revision from Chromium'
 await expect(editor).toBeVisible()
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(marker)
 await page.keyboard.press('Enter')
 const commits=[]
 await page.route(`**/files/${entry.id}/commits`,async route=>{
  commits.push(route.request().postDataJSON())
  if(commits.length!==1)return route.continue()
  const result=await route.fetch()
  assert.equal(result.status(),200)
  await route.abort()
 })
 await page.keyboard.press('ControlOrMeta+s')
 const confirm=frame.getByRole('button',{name:'确认保存结果',exact:true})
 await expect(confirm).toBeVisible({timeout:25000})
 const lateMarker='Unsaved local recovery from Chromium'
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(lateMarker)
 await page.keyboard.press('Enter')
 await frame.getByRole('button',{name:'文件',exact:true}).click()
 const recoveryButton=frame.getByRole('button',{name:'下载未保存草稿副本',exact:true})
 await expect(recoveryButton).toBeEnabled()
 let releaseRecovery
 const holdRecovery=new Promise(resolve=>{releaseRecovery=resolve})
 await page.route(/\/docx\/recovery-draft\?/,async route=>{
  const reply=await route.fetch()
  await holdRecovery
  await route.fulfill({response:reply})
 })
 const recoveryRequest=page.waitForRequest(request=>request.url().includes('/docx/recovery-draft?'),{timeout:15000})
 const downloaded=page.waitForEvent('download',{timeout:20000})
 void downloaded.catch(()=>{})
 await recoveryButton.click()
 try{
  await recoveryRequest
  assert.equal(commits.length,1)
  await expect(confirm).toBeVisible()
  await confirm.evaluate(button=>button.click())
  await expect(confirm).toHaveCount(0)
 }finally{releaseRecovery()}
 const recovery=await downloaded
 assert.equal(recovery.suggestedFilename(),'_'+recoveryStem+'-unsaved-draft.docx')
 assert.ok(Buffer.byteLength(recovery.suggestedFilename(),'utf8')<=255)
 const recoveryPath=join(f.directory,recovery.suggestedFilename())
 await recovery.saveAs(recoveryPath)
 const recoveryBytes=await readFile(recoveryPath)
 const archive=await JSZip.loadAsync(await officeCrypto.decrypt(recoveryBytes,{password:secret}))
 assert.match(await archive.file('word/document.xml').async('string'),new RegExp(lateMarker))
 assert.equal(commits.length,2)
 assert.deepEqual(commits[1],commits[0])
 const saved=await f.files.openFile(f.alice.token,entry.id)
 assert.notEqual(saved.file.revision,original.file.revision)
 assert.equal(saved.documentPasswordProtected,true)
 const bytes=await f.files.readFile(f.alice.token,entry.id,saved.file.revision)
 const zip=await JSZip.loadAsync(await officeCrypto.decrypt(bytes,{password:secret}))
 assert.match(await zip.file('word/document.xml').async('string'),new RegExp(marker))
 assert.doesNotMatch(await zip.file('word/document.xml').async('string'),new RegExp(lateMarker))
 assert.deepEqual(await f.files.readFile(f.alice.token,entry.id,original.file.revision),encrypted)
 page.once('dialog',leave=>{void leave.accept()})
 await frame.locator('html').evaluate(element=>{element.ownerDocument.defaultView.location.reload()})
 await expect(dialog).toBeVisible({timeout:25000})
 await expect(frame.locator('.tiptap.doc-page')).toHaveCount(0)
 const submit=async value=>{
  await dialog.getByLabel('密码',{exact:true}).fill(value)
  await dialog.getByRole('button',{name:'打开',exact:true}).click()
 }
 await submit('wrong')
 await expect(dialog).toContainText('文档密码错误。',{timeout:15000})
 const unlockResponse=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith('/docx/unlock')&&response.status()===200)
 await submit(secret)
 const unlocked=await unlockResponse
 await expect(frame.locator('.tiptap.doc-page').first()).toContainText(marker,{timeout:25000})
 const match=(await f.files.listFiles(f.alice.token)).files.filter(file=>file.name===name)
 assert.equal(match.length,1)
 const opened=await f.files.openFile(f.alice.token,match[0].id)
 assert.equal(opened.documentPasswordProtected,true)
 assert.equal(opened.file.revision,saved.file.revision)

 const secondMarker='Draft kept during reunlock'
 await expect(editor).toBeVisible()
 await editor.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText(secondMarker)
 await page.keyboard.press('Enter')
 const revoke=await page.request.delete(unlocked.url(),{
  headers:{origin:f.origin,'x-csrf-token':await unlocked.request().headerValue('x-csrf-token')},
  data:{unlockId:await unlocked.headerValue('x-dyoffice-docx-unlock')},
 })
 assert.equal(revoke.status(),204)
 await page.keyboard.press('ControlOrMeta+s')
 await frame.getByRole('button',{name:'解锁编辑',exact:true}).click({timeout:25000})
 await expect(frame.locator('.tiptap.doc-page').first()).toContainText(secondMarker)
 const editUnlock=frame.getByRole('dialog').filter({hasText:'解锁编辑'})
 await editUnlock.getByLabel('密码',{exact:true}).fill(secret)
 await editUnlock.getByRole('button',{name:'解锁',exact:true}).click()
 await expect(editor).toContainText(secondMarker,{timeout:20000})
 const nextCommit=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===`/api/v1/files/${entry.id}/commits`&&response.status()===200,{timeout:25000})
 await editor.click()
 await page.keyboard.press('ControlOrMeta+s')
 await nextCommit
 const next=(await f.files.openFile(f.alice.token,entry.id)).file
 assert.notEqual(next.revision,saved.file.revision)
 const sealed=await f.files.readFile(f.alice.token,entry.id,next.revision)
 const nextZip=await JSZip.loadAsync(await officeCrypto.decrypt(sealed,{password:secret}))
 assert.match(await nextZip.file('word/document.xml').async('string'),new RegExp(secondMarker))
 assert.deepEqual(await f.files.readFile(f.alice.token,entry.id,saved.file.revision),bytes)
})

test('Web Word merges CSV and XLSX recipients into workspace and downloadable DOCX files',{timeout:150000},async t=>{
  const f=await fixture(t),{page}=f,file=f.opened.file
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor).toBeVisible({timeout:30000})
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('Greeting for ')
  await page.getByRole('button',{name:'Mailings',exact:true}).click()
  await page.getByRole('button',{name:'Start Mail Merge',exact:true}).click()
  const panel=page.locator('.modal-mailmerge')
  const picker=page.getByRole('dialog',{name:'Select a recipient list',exact:true})
  async function pick(name,mimeType,buffer){
    await panel.getByRole('button',{name:/Select Recipient List/}).click()
    await expect(picker).toBeVisible()
    const [chooser]=await Promise.all([
      page.waitForEvent('filechooser'),
      picker.getByRole('button',{name:'Choose local file…',exact:true}).click(),
    ])
    await chooser.setFiles({name,mimeType,buffer})
    await expect(panel.locator('.mailmerge-source-name')).toHaveText(name)
  }
  const output=page.getByRole('dialog',{name:'Save a copy to your workspace',exact:true})
  const outputFolder=output.getByRole('combobox',{name:'Folder',exact:true})
  async function chooseOutput(){
    await panel.getByRole('button',{name:'Finish & Merge',exact:true}).click()
    await expect(output).toBeVisible({timeout:15000})
  }
  async function merge(name){
    await chooseOutput()
    if(name)await output.getByRole('textbox',{name:'File name',exact:true}).fill(name)
    const [download]=await Promise.all([page.waitForEvent('download'),output.getByRole('button',{name:'Download merge output',exact:true}).click()])
    return download
  }
  async function documentXml(bytes){
    return (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string')
  }
  function expectPaper(xml,width,height){
    const paper=Array.from(xml.matchAll(/<w:pgSz\b[^>]*>/g)).at(-1)?.[0]??''
    assert.match(paper,new RegExp(`\\bw:w="${width}"`))
    assert.match(paper,new RegExp(`\\bw:h="${height}"`))
  }
  const csv='Name,Code\nAda,0007\nGrace,0100'
  await pick('recipients.csv','text/csv',Buffer.from(csv))
  await panel.getByRole('button',{name:'Name',exact:true}).click()
  await panel.getByRole('button',{name:'Code',exact:true}).click()
  await expect(panel.locator('.mailmerge-preview')).toContainText('Ada')
  await panel.getByRole('radio',{name:'One document for all records'}).check()
  const single=await merge()
  assert.equal(single.suggestedFilename(),'native-roundtrip-merged.docx')
  const all=await documentXml(await readFile(await single.path()))
  assert.match(all,/<w:t[^>]*>[^<]*Ada/)
  assert.match(all,/<w:t[^>]*>[^<]*Grace/)
  assert.doesNotMatch(all,/MERGEFIELD/)

  const {csvToXlsxBuffer}=await import('@genoffice/xlsx-gateway/gateway/csv-import-xlsx')
  const recipients=await JSZip.loadAsync(await csvToXlsxBuffer('Name,Code,Start date,Hours,Appointment\nLee,West-007,43889,1.5,1.75\nLee,East-100,43890,2.25,1','Recipients'))
  const sheetPath='xl/worksheets/sheet1.xml'
  const sheet=await recipients.file(sheetPath).async('string')
  const richName='<is><r><t>L</t></r><r><t>ee</t></r><rPh sb="0" eb="3"><t>リー</t></rPh></is>'
  const recipientXml=sheet.replaceAll('<is><t xml:space="preserve">Lee</t></is>',richName)
  assert.equal(recipientXml.split(richName).length-1,2)
  recipients.file(sheetPath,recipientXml.replace(/<c r="(C[23])"[^>]*>/g,'<c r="$1" s="1">').replace(/<c r="(D[23])"[^>]*>/g,'<c r="$1" s="2">').replace(/<c r="(E[23])"[^>]*>/g,'<c r="$1" s="3">'))
  const workbook='xl/workbook.xml',styles='xl/styles.xml'
  recipients.file(workbook,(await recipients.file(workbook).async('string')).replace('<sheets>',"<s:workbookPr xmlns:s='http://schemas.openxmlformats.org/spreadsheetml/2006/main' date1904='true'/><sheets>"))
  const dateStyles=(await recipients.file(styles).async('string'))
    .replace('<cellXfs count="1">','<s:cellXfs xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4">')
    .replace('</cellXfs>',"<s:xf numFmtId='14' xfId='0' applyNumberFormat='1'/><s:xf numFmtId='46' xfId='0' applyNumberFormat='1'/><s:xf numFmtId='20' xfId='0' applyNumberFormat='1'/></s:cellXfs>")
  recipients.file(styles,dateStyles)
  const xlsx=await recipients.generateAsync({type:'nodebuffer'})
  const workspace=createWorkspaceService(f.transactions)
  const folder=await workspace.createFolder(f.alice.token,{name:'Campaigns',parentId:null})
  const savedCsv=Buffer.from('Name,Code\nRiley,0007')
  const csvSource=(await importFile(f,f.alice.token,savedCsv,'online-recipients.csv')).file
  const recipient=(await importFile(f,f.alice.token,xlsx,'recipients.xlsx')).file
  await workspace.moveFile(f.alice.token,recipient.fileId,{folderId:folder.id})
  await importFile(f,f.bob.token,xlsx,'private-recipients.xlsx')
  await panel.getByRole('button',{name:/Select Recipient List/}).click()
  const files=picker.getByRole('listbox',{name:'Workspace files',exact:true})
  await expect(files.getByRole('option',{name:'Campaigns / recipients.xlsx',exact:true})).toBeAttached()
  await expect(files.getByRole('option',{name:'private-recipients.xlsx',exact:false})).toHaveCount(0)
  await picker.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(panel.locator('.mailmerge-source-name')).toHaveText('recipients.csv')
  await panel.getByRole('button',{name:/Select Recipient List/}).click()
  await picker.getByRole('combobox',{name:'File type',exact:true}).selectOption('csv')
  await picker.getByRole('searchbox',{name:'Search files',exact:true}).fill('online-recipients')
  await files.selectOption(csvSource.fileId)
  await picker.getByRole('button',{name:'Use selected file',exact:true}).click()
  await expect(panel.locator('.mailmerge-preview')).toContainText('Riley')
  const recipientStem='A'.repeat(179)+'📨'+'B'.repeat(67)
  const online=await merge(recipientStem)
  assert.equal(online.suggestedFilename(),recipientStem+'.docx')
  const onlinePath=join(f.directory,online.suggestedFilename())
  await online.saveAs(onlinePath)
  assert.match(await documentXml(await readFile(onlinePath)),/<w:t[^>]*>[^<]*Riley/)
  await panel.getByRole('button',{name:/Select Recipient List/}).click()
  await files.selectOption(recipient.fileId)
  const input=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${recipient.fileId}/content`)
  await picker.getByRole('button',{name:'Use selected file',exact:true}).click()
  const response=await input
  assert.ok(response.ok())
  assert.equal(new URL(response.url()).searchParams.get('revision'),recipient.revision)
  await expect(panel.locator('.mailmerge-source-name')).toHaveText('recipients.xlsx')
  await panel.getByRole('button',{name:'Start date',exact:true}).click()
  await panel.getByRole('button',{name:'Hours',exact:true}).click()
  await panel.getByRole('button',{name:'Appointment',exact:true}).click()
  await panel.getByRole('radio',{name:'One document per record'}).check()
  const batch=await merge()
  const zip=await JSZip.loadAsync(await readFile(await batch.path()))
  assert.deepEqual(Object.keys(zip.files),['Lee.docx','Lee-2.docx'])
  for(const [name,code,date,hours,time] of [['Lee.docx','West-007','2024-02-29','36:00:00','18:00:00'],['Lee-2.docx','East-100','2024-03-01','54:00:00','00:00:00']]){
    const xml=await documentXml(await zip.file(name).async('nodebuffer'))
    assert.match(xml,/<w:t[^>]*>[^<]*Lee/)
    assert.ok(xml.includes(code))
    assert.ok(xml.includes(date))
    assert.ok(xml.includes(hours))
    assert.ok(xml.includes(time))
    assert.ok(!xml.includes('1904-01-02'))
    assert.doesNotMatch(xml,/リー/)
    assert.doesNotMatch(xml,/MERGEFIELD/)
  }

  await panel.getByRole('radio',{name:'Label sheet',exact:true}).check()
  const labels=await merge()
  const labelXml=await documentXml(await readFile(await labels.path()))
  assert.match(labelXml,/<w:tbl[ >]/)
  assert.match(labelXml,/<w:t[^>]*>[^<]*Lee/)
  expectPaper(labelXml,12240,15840)

  await panel.getByRole('radio',{name:'Envelopes',exact:true}).check()
  const envelopes=await merge()
  const envelopeZip=await JSZip.loadAsync(await readFile(await envelopes.path()))
  assert.deepEqual(Object.keys(envelopeZip.files),['Lee.docx','Lee-2.docx'])
  const envelopeXml=await documentXml(await envelopeZip.file('Lee.docx').async('nodebuffer'))
  assert.match(envelopeXml,/<w:t[^>]*>[^<]*Lee/)
  expectPaper(envelopeXml,13680,5940)

  await workspace.moveFile(f.alice.token,file.fileId,{folderId:folder.id})
  const archive=await workspace.createFolder(f.alice.token,{name:'Mail merge results',parentId:null})
  await chooseOutput()
  await expect(outputFolder).toHaveValue(folder.id)
  await output.getByRole('button',{name:'Cancel',exact:true}).click()
  assert.equal((await f.files.listFiles(f.alice.token)).files.length,3)
  const existing=(await importFile(f,f.alice.token,f.original,'lEe.docx')).file
  await workspace.moveFile(f.alice.token,existing.fileId,{folderId:archive.id})
  await importFile(f,f.alice.token,f.original,'Lee-3.docx')
  const listCopies=async()=>(await workspace.listFiles(f.alice.token,{folderId:archive.id})).files
  const verifyCopy=async name=>{
    const item=(await listCopies()).find(candidate=>candidate.name===name)
    assert.ok(item,name)
    const {file:copy}=await f.files.openFile(f.alice.token,item.id)
    return documentXml(await f.files.readFile(f.alice.token,copy.fileId,copy.revision))
  }
  const finishes=[]
  async function rejectSecondUpload(){
    let uploads=0
    await page.route('**/api/v1/uploads/*/content',route=>++uploads===2
      ?route.fulfill({status:503,body:'Upload interrupted'})
      :route.continue(),{times:2})
  }
  await rejectSecondUpload()
  await page.route(url=>/^\/api\/v1\/uploads\/[^/]+\/finish$/.test(url.pathname),async route=>{
    finishes.push(route.request().url())
    if(finishes.length===1){
      const response=await route.fetch()
      assert.equal(response.status(),200)
      return route.abort()
    }
    return route.continue()
  })
  await chooseOutput()
  await outputFolder.selectOption(archive.id)
  await output.getByRole('button',{name:'Save copies',exact:true}).click()
  await expect(panel.getByText(/Confirm the original mail merge save/)).toBeVisible({timeout:20000})
  await panel.getByRole('button',{name:'Close',exact:true}).click()
  const confirm=page.getByRole('button',{name:'Confirm mail merge save',exact:true})
  const resume=page.getByRole('button',{name:'Resume mail merge',exact:true})
  const stopRemaining=page.getByRole('button',{name:'Stop remaining documents',exact:true})
  await expect(stopRemaining).toHaveCount(0)
  await confirm.click()
  await expect(resume).toBeVisible()
  await expect(page.getByText('Saved 1 of 2 merged documents.',{exact:true})).toBeVisible()
  assert.deepEqual((await listCopies()).map(item=>item.name).sort(),['Lee-2.docx','lEe.docx'])
  const laterEdit='Template edited after the interrupted upload'
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText(laterEdit)
  await expect(editor).toContainText(laterEdit)
  await resume.click()
  await expect(page.getByText('Saved 2 merged documents.',{exact:true})).toBeVisible({timeout:20000})
  await expect(confirm).toHaveCount(0)
  assert.deepEqual((await listCopies()).map(item=>item.name).sort(),['Lee-2.docx','Lee-3.docx','lEe.docx'])
  assert.equal((await f.files.openFile(f.alice.token,existing.fileId)).file.revision,existing.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,existing.fileId,existing.revision),f.original)
  assert.equal(finishes.length,3)
  assert.equal(finishes[0],finishes[1])
  assert.notEqual(finishes[2],finishes[0])
  for(const [name,code,date,hours,time] of [['Lee-2.docx','West-007','2024-02-29','36:00:00','18:00:00'],['Lee-3.docx','East-100','2024-03-01','54:00:00','00:00:00']]){
    const xml=await verifyCopy(name)
    assert.match(xml,/<w:t[^>]*>[^<]*Lee/)
    assert.ok(xml.includes(code))
    assert.ok(xml.includes(date))
    assert.ok(xml.includes(hours))
    assert.ok(xml.includes(time))
    assert.ok(!xml.includes('1904-01-02'))
    assert.ok(!xml.includes(laterEdit))
    expectPaper(xml,13680,5940)
  }
  await page.getByRole('button',{name:'Start Mail Merge',exact:true}).click()
  await panel.getByRole('radio',{name:'One document per record'}).check()
  await rejectSecondUpload()
  await chooseOutput()
  await outputFolder.selectOption(archive.id)
  await output.getByRole('button',{name:'Save copies',exact:true}).click()
  await expect(panel.getByText(/Saved 1 of 2 merged documents/)).toBeVisible()
  await panel.getByRole('button',{name:'Close',exact:true}).click()
  await stopRemaining.click()
  await expect(resume).toHaveCount(0)
  assert.deepEqual((await listCopies()).map(item=>item.name).sort(),['Lee-2.docx','Lee-3.docx','Lee-4.docx','lEe.docx'])
  const kept=await verifyCopy('Lee-4.docx')
  assert.ok(kept.includes('West-007'))
  assert.ok(kept.includes(laterEdit))
  await page.getByRole('button',{name:'Start Mail Merge',exact:true}).click()
  await panel.getByRole('radio',{name:'Label sheet',exact:true}).check()
  await chooseOutput()
  await output.getByRole('textbox',{name:'File name',exact:true}).fill('Address labels')
  await outputFolder.selectOption(archive.id)
  await output.getByRole('button',{name:'Save copy',exact:true}).click()
  await expect.poll(async()=>(await listCopies()).map(item=>item.name)).toContain('Address labels.docx')
  const savedLabels=await verifyCopy('Address labels.docx')
  assert.match(savedLabels,/<w:tbl[ >]/)
  assert.match(savedLabels,/<w:t[^>]*>[^<]*Lee/)
  expectPaper(savedLabels,12240,15840)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
  assert.equal((await f.files.openFile(f.alice.token,recipient.fileId)).file.revision,recipient.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,recipient.fileId,recipient.revision),xlsx)
  assert.equal((await f.files.openFile(f.alice.token,csvSource.fileId)).file.revision,csvSource.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,csvSource.fileId,csvSource.revision),savedCsv)
  assert.equal((await f.files.listFiles(f.alice.token)).files.length,9)
})

test('Word merges early Excel calendar dates from both workbook epochs',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const {csvToXlsxBuffer}=await import('@genoffice/xlsx-gateway/gateway/csv-import-xlsx')
  await page.goto(f.origin+'/native-docx/?fileId='+f.opened.file.fileId)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor).toBeVisible({timeout:30000})
  await editor.click()
  await page.getByRole('button',{name:'Mailings',exact:true}).click()
  await page.getByRole('button',{name:'Start Mail Merge',exact:true}).click()
  const panel=page.locator('.modal-mailmerge')
  const cases=[[1900,22,60.5,'1900-02-29 12:00:00'],[1904,77,0.5,'1904-01-01 12:00:00'],[1900,45,45930.75,'18:00:00']]
  for(const [index,[epoch,format,serial,expected]] of cases.entries()){
    const book=await JSZip.loadAsync(await csvToXlsxBuffer('Date\n'+serial))
    const workbook='xl/workbook.xml',sheet='xl/worksheets/sheet1.xml',styles='xl/styles.xml'
    book.file(workbook,(await book.file(workbook).async('string')).replace('<sheets>',`<workbookPr date1904="${Number(epoch===1904)}"/><sheets>`))
    book.file(styles,(await book.file(styles).async('string')).replace('<cellXfs count="1">','<cellXfs count="2">').replace('</cellXfs>',`<xf numFmtId="${format}" applyNumberFormat="1"/></cellXfs>`))
    book.file(sheet,(await book.file(sheet).async('string')).replace(/<c r="A2"[^>]*>/,'<c r="A2" s="1">'))
    await panel.getByRole('button',{name:/Select Recipient List/}).click()
    const picker=page.getByRole('dialog',{name:'Select a recipient list',exact:true})
    const [chooser]=await Promise.all([page.waitForEvent('filechooser'),picker.getByRole('button',{name:'Choose local file…',exact:true}).click()])
    const name=`calendar-${epoch}-${format}.xlsx`
    await chooser.setFiles({name,mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:await book.generateAsync({type:'nodebuffer'})})
    await expect(panel.locator('.mailmerge-source-name')).toHaveText(name)
    if(index===0){
      await panel.getByRole('button',{name:'Date',exact:true}).click()
      await panel.getByRole('radio',{name:'One document for all records'}).check()
    }
    await panel.getByRole('button',{name:'Finish & Merge',exact:true}).click()
    const output=page.getByRole('dialog',{name:'Save a copy to your workspace',exact:true})
    const [download]=await Promise.all([page.waitForEvent('download'),output.getByRole('button',{name:'Download merge output',exact:true}).click()])
    const letter=await JSZip.loadAsync(await readFile(await download.path()))
    const xml=await letter.file('word/document.xml').async('string')
    assert.ok(xml.includes(expected))
    if(format===45)assert.doesNotMatch(xml,/2025-09-30/)
  }
})

test('Word mail merge downloads a portable ZIP with distinct letters for duplicate recipient names',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f,id=f.opened.file.fileId
  const stem='CON.'+'报'.repeat(78)+'📈'
  await f.files.renameFile(f.alice.token,id,stem+'季度.docx')
  await page.goto(f.origin+'/native-docx/?fileId='+id)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor).toBeVisible({timeout:30000})
  await editor.click()
  await page.getByRole('button',{name:'Mailings',exact:true}).click()
  await page.getByRole('button',{name:'Start Mail Merge',exact:true}).click()
  const panel=page.locator('.modal-mailmerge')
  await panel.getByRole('button',{name:/Select Recipient List/}).click()
  const picker=page.getByRole('dialog',{name:'Select a recipient list',exact:true})
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),picker.getByRole('button',{name:'Choose local file…',exact:true}).click()])
  const recipients=[['NUL.team','West'],['NUL.team','East'],['José','North'],['Jose\u0301-2','South'],['Jose\u0301','Central']]
  await chooser.setFiles({name:'recipients.csv',mimeType:'text/csv',buffer:Buffer.from(['Name,Code',...recipients.map(row=>row.join(','))].join('\n'))})
  await panel.getByRole('button',{name:'Code',exact:true}).click()
  await panel.getByRole('radio',{name:'One document per record'}).check()
  await panel.getByRole('button',{name:'Finish & Merge',exact:true}).click()
  const output=page.getByRole('dialog',{name:'Save a copy to your workspace',exact:true})
  const [download]=await Promise.all([page.waitForEvent('download'),output.getByRole('button',{name:'Download merge output',exact:true}).click()])
  assert.equal(download.suggestedFilename(),'_'+stem+'-merged.zip')
  const path=join(f.directory,download.suggestedFilename())
  await download.saveAs(path)
  const zip=await JSZip.loadAsync(await readFile(path))
  const names=['_NUL.team.docx','_NUL.team-2.docx','José.docx','Jose\u0301-2.docx','Jose\u0301-3.docx']
  assert.deepEqual(Object.keys(zip.files),names)
  for(const [index,name] of names.entries()){
    const code=recipients[index][1]
    const extracted=join(f.directory,name.normalize('NFC'))
    await writeFile(extracted,await zip.file(name).async('nodebuffer'),{flag:'wx'})
    const letter=await JSZip.loadAsync(await readFile(extracted))
    assert.ok((await letter.file('word/document.xml').async('string')).includes(code))
  }
})

test('Web Word compares an unsaved draft with a local DOCX without changing either file',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  async function comparisonDoc(paragraphs){
    const archive=await JSZip.loadAsync(f.original)
    const xml=await archive.file('word/document.xml').async('string')
    const body=paragraphs.map(text=>`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('')
    archive.file('word/document.xml',xml.replace(/<w:body[\s>][\s\S]*<\/w:body>/,`<w:body>${body}</w:body>`))
    return archive.generateAsync({type:'nodebuffer'})
  }
  const source=await comparisonDoc(['Original title','Shared paragraph','Draft-only paragraph','Shared ending'])
  const {file}=await importFile(f,f.alice.token,source,'comparison-source.docx')
  const candidate=await comparisonDoc(['Updated title','Shared paragraph','Shared ending','Added target paragraph'])
  const {file:savedTarget}=await importFile(f,f.alice.token,candidate,'workspace-target.docx')
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor.getByText('Original title',{exact:true})).toBeVisible({timeout:30000})
  await editor.getByText('Original title',{exact:true}).click()
  await page.keyboard.press('Home')
  await page.keyboard.insertText('Unsaved ')
  await expect(editor.getByText('Unsaved Original title',{exact:true})).toBeVisible()
  await page.getByRole('button',{name:'Review',exact:true}).click()
  const compare=page.getByRole('button',{name:'Compare',exact:true})
  await expect(compare).toBeEnabled()
  const picker=page.getByRole('dialog',{name:'Select a document to compare',exact:true})
  const panel=page.locator('.compare-pane')
  const chooseLocal=async()=>{
    await compare.click()
    await expect(picker).toBeVisible()
    const [chooser]=await Promise.all([
      page.waitForEvent('filechooser'),
      picker.getByRole('button',{name:'Choose local file…',exact:true}).click(),
    ])
    return chooser
  }
  await compare.click()
  await picker.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(panel).toHaveCount(0)
  await compare.click()
  await picker.getByRole('listbox',{name:'Workspace files',exact:true}).selectOption(savedTarget.fileId)
  const [download]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${savedTarget.fileId}/content`),
    picker.getByRole('button',{name:'Use selected file',exact:true}).click(),
  ])
  assert.ok(download.ok())
  assert.equal(new URL(download.url()).searchParams.get('revision'),savedTarget.revision)
  await expect(panel.locator('.compare-meta')).toContainText('workspace-target.docx',{timeout:15000})
  await expect(panel.locator('.compare-changed .compare-left')).toHaveText('Unsaved Original title')
  await expect(panel.locator('.compare-changed .compare-right')).toHaveText('Updated title')
  await panel.getByRole('button',{name:'Close',exact:true}).click()
  const sessionProof='**/api/v1/auth/session-proof'
  await page.route(sessionProof,route=>route.abort())
  await (await chooseLocal()).setFiles({name:'comparison-target.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:candidate})
  await expect(panel.locator('.compare-meta')).toContainText('comparison-target.docx',{timeout:15000})
  await expect(panel.locator('.compare-changed .compare-left')).toHaveText('Unsaved Original title')
  await expect(panel.locator('.compare-changed .compare-right')).toHaveText('Updated title')
  await expect(panel.locator('.compare-removed .compare-left')).toHaveText('Draft-only paragraph')
  await expect(panel.locator('.compare-added .compare-right')).toHaveText('Added target paragraph')
  await expect(panel.locator('.compare-same')).toHaveCount(2)
  await page.unroute(sessionProof)
  await panel.getByRole('button',{name:'Close',exact:true}).click()
  await expect(panel).toHaveCount(0)
  await (await chooseLocal()).element().dispatchEvent('cancel')
  await expect(page.locator('input[type="file"][accept=".docx"]')).toHaveCount(0)
  await expect(panel).toHaveCount(0)
  await (await chooseLocal()).setFiles({name:'invalid.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:Buffer.from('This is not a Word package')})
  await expect(page.locator('.status-msg')).toContainText('Compare failed')
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
  assert.equal((await f.files.openFile(f.alice.token,savedTarget.fileId)).file.revision,savedTarget.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,savedTarget.fileId,savedTarget.revision),candidate)
  assert.equal((await f.files.listFiles(f.alice.token)).files.length,3)
})

test('workspace print shortcut follows the focused document tab', { timeout: 90_000 }, async t => {
  const localShellDirectory=process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell/',import.meta.url))
  const f=await fixture(t,{localShellDirectory}), {page}=f
  const first=f.opened.file
  const {file:second}=await importFile(f,f.alice.token,f.original,'second-print.docx')
  const frame=id=>page.frameLocator(`.workspace-document-frame[data-document-id="${id}"]`)
  await page.goto(f.origin+'/?print-shortcut=1#/file/'+first.fileId)
  await expect(frame(first.fileId).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:25000})
  await page.evaluate(id=>{location.hash='#/file/'+id},second.fileId)
  await expect(frame(second.fileId).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:25000})

  for (const [name,active,inactive] of [
    ['second-print.docx',second.fileId,first.fileId],
    ['native-roundtrip.docx',first.fileId,second.fileId],
  ]) {
    const tab=page.getByRole('tab',{name,exact:true})
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected','true')
    await expect(page.locator(`.workspace-document[data-file-id="${active}"] .document-loading-content`)).toHaveAttribute('data-loading','false')
    await tab.focus()
    await expect(tab).toBeFocused()
    await page.keyboard.press('ControlOrMeta+p')
    const dialog=frame(active).locator('.modal.print-dialog')
    await expect(dialog).toBeVisible()
    await expect(frame(inactive).locator('.modal.print-dialog')).toHaveCount(0)
    await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
    await expect(dialog).toBeHidden()
  }
  const home=page.locator('.tab-home')
  await home.click()
  await expect(home).toHaveAttribute('aria-selected','true')
  await home.focus()
  await page.keyboard.press('ControlOrMeta+p')
  await expect(page.locator('.file-search input')).toBeFocused()
})

test('native Word exports a named PDF with mixed paper and bookmark links inside the selected range', { timeout: 90_000 }, async t => {
  const f = await fixture(t), {page} = f
  const zip = await JSZip.loadAsync(f.original)
  const portrait='<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>'
  const landscape='<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/></w:sectPr>'
  zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:pPr>${portrait}</w:pPr><w:bookmarkStart w:id="1" w:name="ExcludedBookmark"/><w:r><w:t>Excluded section</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>
    <w:p><w:pPr>${portrait}</w:pPr><w:r><w:t xml:space="preserve">Portrait section </w:t></w:r>
      <w:hyperlink w:anchor="LandscapeBookmark"><w:r><w:t>Go to landscape</w:t></w:r></w:hyperlink>
      <w:r><w:t xml:space="preserve"> </w:t></w:r>
      <w:hyperlink w:anchor="ExcludedBookmark"><w:r><w:t>Go to excluded</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p><w:bookmarkStart w:id="2" w:name="LandscapeBookmark"/><w:r><w:t>Landscape section</w:t></w:r><w:bookmarkEnd w:id="2"/></w:p>${landscape}
  </w:body></w:document>`)
  const original=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,original,'mixed-paper.docx')
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  await expect(page.locator('.tiptap.ProseMirror').first()).toContainText('Landscape section')
  await expect(page.getByRole('complementary',{name:'Document notifications'}).getByText(/No model is available/)).toBeVisible()
  const originalTitle=await page.title()
  await page.evaluate(()=>{
    window.print=()=>{
      document.documentElement.dataset.printTitle=document.title
      window.dispatchEvent(new Event('beforeprint'))
    }
  })
  await page.keyboard.press('ControlOrMeta+p')
  const dialog=page.locator('.modal.print-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.locator('.pagination-preview .pv-page')).toHaveCount(3)
  await dialog.getByRole('radio',{name:'Custom range',exact:true}).check()
  await dialog.getByPlaceholder('e.g. 1,3,5-8').fill('２－３')
  const fileName=dialog.getByRole('textbox',{name:'File name',exact:true})
  const exportPdf=dialog.getByRole('button',{name:'Export PDF',exact:true})
  await expect(fileName).toHaveValue('mixed-paper')
  await fileName.fill('   ')
  await expect(exportPdf).toBeDisabled()
  await expect(dialog.getByRole('button',{name:'Print',exact:true})).toBeEnabled()
  await fileName.fill('Binding proof.pdf')
  await exportPdf.click()
  await expect(page.locator('style[data-docs-print-paper]')).toHaveCount(1)
  await expect(page.locator('html')).toHaveAttribute('data-print-title','Binding proof')
  try {
    const bytes=await page.pdf({preferCSSPageSize:true,printBackground:true})
    const printed=await PDFDocument.load(bytes)
    assert.deepEqual(printed.getPages().map(p=>[Math.round(p.getWidth()),Math.round(p.getHeight())]),[[612,792],[792,612]])
    const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task=getDocument({data:Uint8Array.from(bytes)})
    try {
      const doc=await task.promise
      const text=async n=>(await (await doc.getPage(n)).getTextContent()).items.map(item=>item.str??'').join(' ')
      assert.match(await text(1),/Portrait section/)
      assert.doesNotMatch(await text(1),/Excluded section/)
      assert.match(await text(2),/Landscape section/)
      const links=(await (await doc.getPage(1)).getAnnotations()).filter(annotation=>annotation.subtype==='Link')
      assert.equal(links.length,1,'Only the bookmark whose destination is printed should be linked')
      const destination=typeof links[0].dest==='string'?await doc.getDestination(links[0].dest):links[0].dest
      assert.ok(destination?.[0],'The bookmark must resolve to a PDF destination')
      assert.equal(await doc.getPageIndex(destination[0]),1,'The bookmark must land on the printed landscape page')
    } finally {
      await task.destroy()
    }
  } finally {
    await page.evaluate(()=>window.dispatchEvent(new Event('afterprint')))
  }
  await expect(dialog).toBeHidden()
  await expect(page.locator('style[data-docs-print-paper]')).toHaveCount(0)
  await expect.poll(()=>page.title()).toBe(originalTitle)
  await page.keyboard.press('ControlOrMeta+p')
  await dialog.getByRole('textbox',{name:'File name',exact:true}).fill('Ignored by ordinary printing')
  await dialog.getByRole('button',{name:'Print',exact:true}).click()
  try {
    await expect(page.locator('html')).toHaveAttribute('data-print-title',originalTitle)
  } finally {
    await page.evaluate(()=>window.dispatchEvent(new Event('afterprint')))
  }
  await expect(dialog).toBeHidden()
  await page.getByRole('button',{name:'Convert',exact:true}).click()
  await page.getByRole('button',{name:'Convert to PDF…',exact:true}).click()
  await expect(page.locator('style[data-docs-print-paper]')).toHaveCount(1,{timeout:25000})
  try{
    const printed=await PDFDocument.load(await page.pdf({preferCSSPageSize:true,printBackground:true}))
    assert.deepEqual(printed.getPages().map(p=>[Math.round(p.getWidth()),Math.round(p.getHeight())]),[[612,792],[612,792],[792,612]])
  }finally{await page.evaluate(()=>window.dispatchEvent(new Event('afterprint')))}
  await expect(page.locator('style[data-docs-print-paper]')).toHaveCount(0)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Word downloads a long-named Markdown archive with editable draft text and working image links', {timeout:90000}, async t => {
  const f=await fixture(t),{page}=f
  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64')
  const doc=await parseDocx(f.original)
  const retained=doc.blocks.filter(block=>!block.hidden&&block.docxIndex!==null)
    .map(block=>({kind:'original',docxIndex:block.docxIndex}))
  const original=Buffer.from(await saveDocx(doc,[...retained,{
    kind:'image',image:{base64:gif.toString('base64'),mime:'image/gif',widthPx:36,heightPx:18},
  }]))
  const {file}=await importFile(f,f.alice.token,original,'Report with picture.docx')
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor.locator('img').first()).toBeVisible({timeout:30000})
  await editor.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.insertText('Unsaved report title')
  await page.keyboard.press('ControlOrMeta+Shift+s')
  const dialog=page.getByRole('dialog',{name:/^(Save a copy to your workspace|Download a copy)$/})
  await dialog.getByRole('combobox',{name:'File format',exact:true}).selectOption('md')
  const prefix='季'.repeat(81)+' (A)',name=prefix+'📈期'
  await dialog.getByRole('textbox',{name:'File name'}).fill(name)
  const [download]=await Promise.all([page.waitForEvent('download'),dialog.getByRole('button',{name:'Download copy',exact:true}).click()])
  const dir=await mkdtemp(join(tmpdir(),'dyoffice-word-md-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  assert.equal(download.suggestedFilename(),prefix+'📈.zip')
  execFileSync('python3',['-m','zipfile','-e',await download.path(),dir])
  const markdown=await readFile(join(dir,prefix+'📈.md'),'utf8')
  assert.match(markdown,/Unsaved report title/)
  const image=/!\[[^\]]*\]\(([^)]+)\)/.exec(markdown)
  assert.ok(image)
  const path=decodeURIComponent(image[1])
  assert.equal(path,prefix+'_files/image1.gif')
  assert.deepEqual(await readFile(join(dir,path)),gif)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Word exports a 255-byte document name to an extractable PNG archive', {timeout:90000}, async t => {
  const f = await fixture(t), {page} = f
  const stem = '报'.repeat(81) + '🧾'
  const name = stem + '表.docx'
  assert.equal(Buffer.byteLength(name),255)
  const zip = await JSZip.loadAsync(f.original)
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Quarterly report</w:t></w:r></w:p></w:body></w:document>')
  const original = await zip.generateAsync({type:'nodebuffer'})
  const {file} = await importFile(f,f.alice.token,original,name)
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  await expect(page.locator('.tiptap.doc-page').first()).toContainText('Quarterly report')
  await page.getByRole('button',{name:'File',exact:true}).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as Images…',exact:true}).click(),
  ])
  const dir = await mkdtemp(join(tmpdir(),'dyoffice-docx-png-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  execFileSync('python3',['-m','zipfile','-e',await download.path(),dir])
  const pageName = stem+'-01.png'
  assert.deepEqual(await readdir(dir),[pageName])
  const png = PNG.sync.read(await readFile(join(dir,pageName)))
  assert.ok(png.width > 0 && png.height > 0)
  assert.equal(download.suggestedFilename(),stem+'-png.zip')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('native Word exports unsaved mixed-paper pages as numbered PNGs', {timeout:150000}, async t => {
  const f = await fixture(t), {page} = f
  const zip = await JSZip.loadAsync(f.original)
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p/><w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>
    <w:p><w:r><w:rPr><w:rFonts w:ascii="Export proof mono" w:hAnsi="Export proof mono"/><w:color w:val="D02040"/><w:sz w:val="60"/></w:rPr><w:t>Landscape second sheet</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/></w:sectPr>
    </w:body></w:document>`)
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  zip.file('word/fontTable.xml',`<w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${rel}"><w:font w:name="Export proof mono"><w:embedRegular r:id="proof"/></w:font></w:fonts>`)
  zip.file('word/_rels/fontTable.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="proof" Type="${rel}/font" Target="fonts/proof.ttf"/></Relationships>`)
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  zip.file('word/_rels/document.xml.rels',rels.replace('</Relationships>',`<Relationship Id="fontTable" Type="${rel}/fontTable" Target="fontTable.xml"/></Relationships>`))
  const contentTypes = await zip.file('[Content_Types].xml').async('string')
  zip.file('[Content_Types].xml',contentTypes.replace('</Types>','<Default Extension="ttf" ContentType="application/x-font-ttf"/><Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/></Types>'))
  zip.file('word/fonts/proof.ttf',await readFile(new URL('../../../docs/src/renderer/fonts/LiberationMono-Regular.ttf',import.meta.url)))
  const mixed = await parseDocx(await zip.generateAsync({type:'nodebuffer'}))
  assert.equal(mixed.embeddedFonts?.[0]?.family,'Export proof mono')
  const tile = new PNG({width:3,height:2})
  for (let i=0;i<tile.data.length;i+=4) tile.data.set([32,190,64,255],i)
  const image = {base64:PNG.sync.write(tile).toString('base64'),mime:'image/png',widthPx:48,heightPx:24}
  const retained = mixed.blocks.filter(b => !b.hidden && b.docxIndex !== null)
    .map(b => ({kind:'original',docxIndex:b.docxIndex}))
  const original = Buffer.from(await saveDocx(mixed,[...retained,{kind:'image',image}]))
  const {file} = await importFile(f,f.alice.token,original,'Mixed sheets.docx')
  await page.addInitScript(() => {
    window.showDirectoryPicker = async options => {
      window.folderPick = [options.mode, navigator.userActivation.isActive]
      window.pickedMode = window.folderMode
      if (window.folderMode === 'cancel') throw new DOMException('Cancelled', 'AbortError')
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures', {create:true})
      window.imageWrites = []
      return {name:directory.name, async getFileHandle(name, options) {
        const file = await directory.getFileHandle(name, options)
        if (!options?.create) return file
        window.imageWrites.push(name)
        if (window.folderMode !== 'fail' || window.imageWrites.length !== 2) return file
        return {async createWritable() {
          const stream = await file.createWritable()
          return {
            async write(data) { await stream.write(data); throw Error('Disk full') },
            abort: () => stream.abort(), close: () => stream.close(),
          }
        }}
      }}
    }
  })
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor = page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await expect(editor).toContainText('Landscape second sheet')
  const textWidth = await page.evaluate(async () => {
    await document.fonts.ready
    if (![...document.fonts].some(face => face.family==='Export proof mono' && face.status==='loaded')) throw Error('Missing embedded font')
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.font = '80px "Export proof mono"'
    const ink = ctx.measureText('Landscape second sheet')
    return ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight
  })
  await editor.focus()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.insertText('Only in the unsaved portrait draft')
  async function downloadImages(tab,menu) {
    await tab.getByRole('button',{name:menu,exact:true}).click()
    const images = tab.getByRole('button',{name:'Export as Images…',exact:true})
    await expect(images).toBeEnabled()
    const [download] = await Promise.all([tab.waitForEvent('download',{timeout:45000}),images.click()])
    assert.equal(download.suggestedFilename(),'Mixed sheets-png.zip')
    const archive = await JSZip.loadAsync(await readFile(await download.path()))
    assert.deepEqual(Object.keys(archive.files),['Mixed sheets-01.png','Mixed sheets-02.png'])
    return archive
  }
  const archive = await downloadImages(page,'Convert')
  for (const [i,part] of Object.values(archive.files).entries()) {
    const png = PNG.sync.read(await part.async('nodebuffer'))
    assert.deepEqual([png.width,png.height],i === 0 ? [1632,2112] : [2112,1632])
    let black = 0, red = 0, green = 0, footerInk = 0, left = png.width, right = 0
    for (let offset=0;offset<png.data.length;offset+=4) {
      const r = png.data[offset], g = png.data[offset+1], b = png.data[offset+2]
      if (Math.max(r,g,b)<110) black++
      if (g>160 && r<55 && b<90) green++
      if (r>140 && g<90 && b<120) {
        const x = (offset/4)%png.width
        left = Math.min(left,x)
        right = Math.max(right,x)
        red++
      }
      if (offset >= (png.height-48)*png.width*4 && Math.min(r,g,b)<235) footerInk++
    }
    if (i===0) { assert.ok(black>500,'unsaved paragraph is visible'); assert.equal(red,0) }
    else {
      assert.ok(red>1000,'second section retains its red text')
      assert.ok(Math.abs(right-left+1-textWidth)<8,`embedded font ink width: ${right-left+1}, expected ${textWidth}`)
      assert.ok(green>=90*44 && green<=96*48,'embedded image retains its color and display size')
    }
    assert.equal(footerInk,0,'preview page-number badge is excluded')
  }
  await expect(page.locator('.pagination-preview')).toHaveCount(0)
  await expect(editor).toContainText('Only in the unsaved portrait draft')
  async function saveFolder(menu, mode) {
    await page.evaluate(mode => { window.folderMode = mode }, mode)
    await page.getByRole('button',{name:menu,exact:true}).click()
    await page.getByRole('button',{name:'Save page images to folder…',exact:true}).click({timeout:5000})
    await expect.poll(()=>page.evaluate(()=>window.pickedMode)).toBe(mode)
  }
  const folderDownloads = []
  page.on('download', download => folderDownloads.push(download.suggestedFilename()))
  await saveFolder('File','cancel')
  assert.deepEqual(await page.evaluate(() => window.folderPick), ['readwrite',true])
  await expect(page.locator('.pagination-preview')).toHaveCount(0)
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures',{create:true})
    for (const name of ['Mixed sheets-02.png','Keep.txt']) {
      const stream = await (await dir.getFileHandle(name,{create:true})).createWritable()
      await stream.write('original')
      await stream.close()
    }
  })
  const folderBytes = async name => Buffer.from(await page.evaluate(async name => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
    const file = await (await dir.getFileHandle(name)).getFile()
    return Array.from(new Uint8Array(await file.arrayBuffer()))
  }, name))
  await saveFolder('Convert','fail')
  await expect(page.locator('.status-msg')).toContainText('1 / 2 images to Pictures. Mixed sheets (2)-02.png: Disk full',{timeout:45000})
  assert.deepEqual(await page.evaluate(()=>window.imageWrites),['Mixed sheets-01.png','Mixed sheets (2)-02.png'])
  assert.deepEqual(await folderBytes('Mixed sheets-01.png'),await archive.file('Mixed sheets-01.png').async('nodebuffer'))
  assert.equal((await folderBytes('Mixed sheets-02.png')).toString(),'original')
  await saveFolder('File','save')
  await expect(page.locator('.status-msg')).toContainText('Exported 2 images to Pictures',{timeout:45000})
  await expect(page.locator('.pagination-preview')).toHaveCount(0)
  const retryNames = await page.evaluate(()=>window.imageWrites)
  assert.equal(retryNames.length,2)
  assert.match(retryNames[0],/^Mixed sheets \(\d+\)-01\.png$/)
  assert.match(retryNames[1],/^Mixed sheets \(\d+\)-02\.png$/)
  for (const [index,name] of Object.keys(archive.files).entries())
    assert.deepEqual(await folderBytes(retryNames[index]),await archive.file(name).async('nodebuffer'))
  assert.deepEqual(await folderBytes('Mixed sheets-01.png'),await archive.file('Mixed sheets-01.png').async('nodebuffer'))
  assert.equal((await folderBytes('Mixed sheets-02.png')).toString(),'original')
  assert.equal((await folderBytes('Keep.txt')).toString(),'original')
  assert.deepEqual(folderDownloads,[])
  await f.preferences.update(f.alice.token,{theme:'dark',documentTheme:'dark'})
  const reader = await f.context.newPage()
  await reader.addInitScript(() => { window.showDirectoryPicker = undefined })
  await reader.goto(f.origin+'/native-docx/?fileId='+file.fileId+'&sourceRevision='+file.revision)
  await expect(reader.locator('.tiptap.doc-page').first()).toHaveAttribute('contenteditable','false')
  await expect(reader.locator('html')).toHaveAttribute('data-theme','dark')
  // Fail the landscape canvas after the portrait page has been encoded.
  // An export retry must build the archive afresh.
  await reader.evaluate(() => {
    const canvas = HTMLCanvasElement.prototype
    const toBlob = canvas.toBlob, toDataURL = canvas.toDataURL
    canvas.toBlob = function(...args) {
      if (this.width===2112 && this.height===1632) throw Error('Landscape encoding failed')
      return toBlob.apply(this,args)
    }
    canvas.toDataURL = function(...args) {
      if (this.width===2112 && this.height===1632) {
        canvas.toBlob = toBlob
        canvas.toDataURL = toDataURL
        throw Error('Landscape encoding failed')
      }
      return toDataURL.apply(this,args)
    }
  })
  const downloads = []
  reader.on('download',file => downloads.push(file.suggestedFilename()))
  await reader.getByRole('button',{name:'File',exact:true}).click()
  await expect(reader.getByRole('button',{name:'Save page images to folder…'})).toHaveCount(0)
  await reader.getByRole('button',{name:'Export as Images…',exact:true}).click()
  await expect(reader.locator('.status-msg')).toContainText('Image export failed',{timeout:30000})
  await expect(reader.locator('.pagination-preview')).toHaveCount(0)
  assert.deepEqual(downloads,[])
  const saved = await downloadImages(reader,'File')
  assert.deepEqual(downloads,['Mixed sheets-png.zip'])
  const imageBytes = (zip,index) => Object.values(zip.files)[index].async('nodebuffer')
  assert.deepEqual(await imageBytes(saved,1),await imageBytes(archive,1),'unchanged landscape page in both themes')
  const savedPage = PNG.sync.read(await imageBytes(saved,0))
  assert.ok(savedPage.data.every(value => value===255),'saved portrait page is blank')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('native Word shares live draft text only after consent and stops after saving', { timeout: 90_000 }, async t => {
  const f = await fixture(t), fileId = f.opened.file.fileId
  const opening = f.page.waitForEvent('popup')
  await f.page.evaluate(({origin,fileId}) => {
    window.receivedDrafts = []
    const child = window.open(origin + '/native-docx/?fileId=' + fileId)
    window.addEventListener('message', event => {
      if (event.origin === origin && event.source === child && event.data?.type === 'dsh-dyoffice:draft')
        window.receivedDrafts.push(event.data.draft)
    })
    setInterval(() => child.postMessage({type:'dsh-dyoffice:draft-request',fileId},origin),200)
  },{origin:f.origin,fileId})
  const popup = await opening
  const editor = popup.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({timeout:45000})
  await editor.click()
  await popup.keyboard.press('Control+End')
  await popup.keyboard.press('Enter')
  await popup.keyboard.insertText('Draft shared before save')
  const share = popup.getByRole('button',{name:'Share unsaved text with DSH'})
  await expect(share).toBeVisible()
  assert.deepEqual(await f.page.evaluate(() => window.receivedDrafts),[])
  await share.click()
  await expect.poll(() => f.page.evaluate(() => window.receivedDrafts.at(-1)?.text)).toContain('Draft shared before save')
  assert.equal((await f.files.openFile(f.alice.token,fileId)).file.revision,f.opened.file.revision)
  await editor.click()
  await popup.keyboard.press('Control+s')
  await expect.poll(() => f.page.evaluate(() => window.receivedDrafts.at(-1)),{timeout:20000}).toBe(null)
})

async function openStreamedDshDraft(t) {
  const f = await fixture(t,{assistantChannels:true})
  const {createCsrfService} = await import('../../server/src/modules/auth/csrf.ts')
  const csrf = createCsrfService({db:f.db,deploymentId:f.deploymentId,origin:f.origin,key:f.csrfKey})
  const base = '/api/v1/assistant-channels'
  const post = (path,payload,headers={cookie:'__Host-dyoffice-session='+f.alice.token,origin:f.origin,'x-csrf-token':csrf.sessionToken(f.alice.token)}) =>
    f.app.inject({method:'POST',url:base+path,headers,payload})
  const channel = await post('/channels',{})
  assert.equal(channel.statusCode,200,channel.body)
  const member = await post('/channels/'+channel.json().conversationId+'/dsh-token',{allowCreate:true})
  assert.equal(member.statusCode,200,member.body)
  const headers = {authorization:'Bearer '+member.json().memberToken}
  const created = await post('/member/documents',{format:'docx',title:'Direct draft'},headers)
  assert.equal(created.statusCode,200,created.body)
  const {fileId,previewProof} = created.json()
  const grant = await post('/member/documents/'+fileId+'/draft-sync',{origin:f.origin,write:true},{...headers,'x-dyoffice-document-preview':previewProof})
  assert.equal(grant.statusCode,200,grant.body)
  const initial = (await f.files.openFile(f.alice.token,fileId)).file.revision
  await f.context.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'office-model',label:'Office model'}],defaultId:'office-model'}}))
  await f.context.addInitScript(()=>{
    const fetch=window.fetch.bind(window)
    window.officeDraftRequests=[]
    window.fetch=(resource,init)=>{
      if(resource!=='/api/v1/ai/turns' || init?.method!=='POST')return fetch(resource,init)
      window.officeDraftRequests.push(JSON.parse(init.body))
      const event=(type,data)=>new TextEncoder().encode('event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n')
      if(window.officeDraftRequests.length===1) {
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(event('tool_call',{id:'write-plan',name:'write_document',input:{plan:'概述目标和流程'}}))
            controller.enqueue(event('done',{}))
            controller.close()
          },
        }),{headers:{'Content-Type':'text/event-stream'}}))
      }
      if(window.officeDraftRequests.length>2) {
        const request=window.officeDraftRequests.at(-1).request
        const question=request.messages.at(-1).text
        const text=request.messages.at(-1).role==='tool'?'Word 草稿已完成。':
          question?.includes('怎么安排签到？')?'收到：怎么安排签到？':question?.includes('再简短说明一下')?'收到：再简短说明一下':'本地对话正常。'
        return Promise.resolve(new Response(
          `event: delta\ndata: ${JSON.stringify({text})}\n\nevent: done\ndata: {}\n\n`,
          {headers:{'Content-Type':'text/event-stream'}}))
      }
      return Promise.resolve(new Response(new ReadableStream({
        start(controller){
          controller.enqueue(event('delta',{text:'<h1>活动目标</h1><p>提高交流效率</p>'}))
          window.finishOfficeDraft=(reason)=>{
            try { controller.enqueue(event('delta',{text:'<h2>活动流程</h2><p>签到和交流</p>'})) } catch { return }
            if(reason) controller.enqueue(event('stop_reason',{reason}))
            controller.enqueue(event('done',{}))
            controller.close()
          }
        },
        cancel(){},
      }),{headers:{'Content-Type':'text/event-stream'}}))
    }
  })
  const opening = f.page.waitForEvent('popup')
  await f.page.evaluate(({origin,fileId,ticket}) => {
    window.receivedDrafts = []
    window.writing = {id:crypto.randomUUID(),topic:'活动策划',skill:{name:'events',content:'Include a registration desk. '+ 'Task reference. '.repeat(170)+'Include the event owner.'}}
    window.writeReceipt = null
    const child = window.open(origin+'/native-docx/?fileId='+fileId)
    window.addEventListener('message', event => {
      if (event.origin === origin && event.source === child && event.data?.type === 'dsh-dyoffice:draft') {
        window.receivedDrafts.push(event.data.draft)
        window.writeReceipt = event.data.writing
        window.officeAnswer = event.data.followup
      }
    })
    setInterval(() => child.postMessage({type:'dsh-dyoffice:draft-request',fileId,ticket,writing:window.writing,followup:window.officeQuestion},origin),250)
  },{origin:f.origin,fileId,ticket:grant.json().ticket})
  const popup = await opening
  const editor = popup.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({timeout:45000})
  await expect(popup.getByRole('button',{name:'Pause live text'})).toBeVisible()
  await expect.poll(() => f.page.evaluate(() => window.writeReceipt?.state)).toBe('writing')
  await expect(editor).toContainText('提高交流效率')
  const assistant=popup.getByRole('complementary',{name:'AI Assistant'})
  const conversation=assistant.locator('.ai-chat')
  await expect(conversation.locator('.ai-msg-user').filter({hasText:'活动策划'})).toHaveCount(1)
  const runningSteps=conversation.locator('.ai-msg-assistant .ai-work-group-summary.running')
  await expect(runningSteps).toBeVisible()
  await expect(runningSteps).toHaveAttribute('aria-expanded','false')
  await expect(runningSteps).toContainText('write_document')
  await expect(runningSteps.locator('.ai-work-group-label')).toHaveCSS('white-space','nowrap')
  await expect(conversation.locator('.ai-work-group-body')).toHaveCSS('transition-duration','0s')
  const requests=await popup.evaluate(()=>window.officeDraftRequests)
  assert.equal(requests.length,2)
  assert.equal(requests[0].modelId,'office-model')
  assert.match(requests[0].request.messages.at(-1).text,/活动策划/)
  assert.ok(requests[0].request.tools.some(t=>t.name==='write_document'))
  assert.match(requests[0].request.messages.at(-1).text,/Include a registration desk/)
  assert.match(requests[1].request.messages.at(-1).text,/Include a registration desk/)
  assert.match(requests[1].request.messages.at(-1).text,/Include the event owner/)
  assert.deepEqual(requests[1].request.tools,[])
  assert.match(requests[1].request.messages.at(-1).text,/概述目标和流程/)
  await expect.poll(() => f.page.evaluate(() => window.receivedDrafts.at(-1)?.text)).toContain('提高交流效率')
  assert.equal((await f.files.openFile(f.alice.token,fileId)).file.revision,initial)
  const finish = reason => popup.evaluate(value => window.finishOfficeDraft(value),reason)
  return {f,popup,conversation,editor,fileId,initial,finish}
}

test('native Word streams DyOffice writing and shows the returned DSH review', { timeout: 90_000 }, async t => {
  const {f,popup,conversation,fileId,initial,finish} = await openStreamedDshDraft(t)
  const summary = conversation.locator('.ai-work-group-summary')
  const summaryPosition = () => summary.evaluate(button => {
    const reply = button.closest('.ai-msg-assistant').getBoundingClientRect()
    const caret = button.querySelector('.ai-tool-chip-caret').getBoundingClientRect()
    return {x: caret.left - reply.left, y: button.getBoundingClientRect().top - reply.top}
  })
  const runningPosition = await summaryPosition()
  const indicator = summary.locator('.ai-tool-chip-spinner')
  const ripple = await indicator.evaluate(dot => {
    const [animation] = dot.getAnimations({subtree:true})
    if (!animation) return null
    const sample = time => {
      animation.currentTime = time
      const {x, y, width, height} = dot.getBoundingClientRect()
      const ring = getComputedStyle(dot, '::before')
      return {
        bounds: [x, y, width, height],
        dotOpacity: getComputedStyle(dot).opacity,
        scale: new DOMMatrixReadOnly(ring.transform === 'none' ? undefined : ring.transform).a,
        ringOpacity: Number(ring.opacity),
      }
    }
    animation.pause()
    const start = sample(0)
    const middle = sample(animation.effect.getComputedTiming().duration / 2)
    return {start, middle}
  })
  assert.ok(ripple && ripple.middle.scale > ripple.start.scale, 'The running indicator has an expanding ring')
  assert.ok(ripple.middle.ringOpacity < ripple.start.ringOpacity, 'The ring fades as it expands')
  assert.equal(ripple.middle.dotOpacity, ripple.start.dotOpacity)
  assert.deepEqual(ripple.start.bounds, ripple.middle.bounds)
  await popup.emulateMedia({reducedMotion: 'reduce'})
  await expect.poll(() => indicator.evaluate(dot => dot.getAnimations({subtree:true}).length)).toBe(0)
  await popup.emulateMedia({reducedMotion: 'no-preference'})
  await finish()
  await expect.poll(() => f.page.evaluate(() => window.writeReceipt?.state),{timeout:20_000}).toBe('saved')
  await expect(summary).not.toHaveClass(/running/)
  const completedPosition = await summaryPosition()
  assert.deepEqual(
    {
      caretShift: Math.abs(completedPosition.x - runningPosition.x) > 0.5,
      rowShift: Math.abs(completedPosition.y - runningPosition.y) > 0.5,
    },
    {caretShift: false, rowShift: false},
  )
  const saved = (await f.files.openFile(f.alice.token,fileId)).file
  assert.notEqual(saved.revision, initial)
  assert.equal(await f.page.evaluate(()=>window.writeReceipt.revision),saved.revision)
  assert.deepEqual(await f.page.evaluate(()=>Object.keys(window.writeReceipt).sort()),['id','reply','revision','state'])
  await f.page.evaluate(()=>{window.writing.review={state:'ready',text:'建议明确活动负责人与场地。'}})
  await expect(conversation.locator('.ai-msg-assistant').filter({hasText:'Word 草稿已完成。'})).toHaveCount(1)
  await expect(conversation.locator('.dyoffice-collaboration-message').filter({hasText:'建议明确活动负责人与场地。'})).toBeVisible()
  assert.equal(await f.page.evaluate(()=>window.writeReceipt.reply),'Word 草稿已完成。')
  for(const question of ['怎么安排签到？','再简短说明一下']) {
    await f.page.evaluate(question=>{window.officeQuestion={id:crypto.randomUUID(),question}},question)
    await expect(conversation.getByText('收到：'+question,{exact:true})).toBeVisible()
  }
  await f.page.evaluate(()=>{delete window.officeQuestion.question;window.officeAnswer=null})
  await expect.poll(()=>f.page.evaluate(()=>window.officeAnswer?.answer)).toBe('收到：再简短说明一下')
  await f.page.evaluate(()=>{window.officeQuestion={id:crypto.randomUUID()};window.officeAnswer=null})
  await expect.poll(()=>f.page.evaluate(()=>window.officeAnswer?.state)).toBe('unknown')
  await f.page.evaluate(()=>{window.officeQuestion={id:crypto.randomUUID(),scope:'previous-editor',question:'Old instruction'};window.officeAnswer=null})
  await expect.poll(()=>f.page.evaluate(()=>window.officeAnswer?.state)).toBe('unknown')
  const requests=await popup.evaluate(()=>window.officeDraftRequests)
  assert.equal(requests.length,5)
  const handoffReport=requests[2].request
  assert.equal(handoffReport.messages.at(-1).role,'tool')
  assert.match(handoffReport.messages.at(-1).results[0].output,/Content written by the system/)
  const followup=requests[4].request
  assert.ok(followup.tools.some(t=>t.name==='write_document'))
  assert.match(followup.messages.at(-1).text,/再简短说明一下/)
  assert.doesNotMatch(JSON.stringify(followup.messages),/Include a registration desk/)
  assert.ok(followup.messages.some(m=>m.role==='assistant'&&m.text?.includes('收到：怎么安排签到？')))
  const zip = await JSZip.loadAsync(await f.files.readFile(f.alice.token,fileId,saved.revision))
  const xml = await zip.file('word/document.xml').async('string')
  assert.match(xml,/提高交流效率/)
  assert.match(xml,/签到和交流/)
  assert.doesNotMatch(xml,/建议明确/)
  const composer=popup.locator('.ai-panel textarea')
  await composer.fill('直接问 Office 的私人问题')
  await composer.press('Enter')
  await expect(conversation.getByText('本地对话正常。',{exact:true})).toBeVisible()
  const native=(await popup.evaluate(()=>window.officeDraftRequests)).at(-1).request
  assert.ok(native.tools.some(tool=>tool.name==='write_document'))
  assert.match(native.messages.at(-1).text,/直接问 Office 的私人问题/)
  assert.ok(native.messages.some(m=>m.role==='assistant'&&m.text?.includes('收到：再简短说明一下')))

})

test('native Word reports truncated writing without handing it to DSH for review', { timeout: 90_000 }, async t => {
  const {f,conversation,fileId,initial,finish} = await openStreamedDshDraft(t)
  await finish('max_tokens')
  await expect.poll(() => f.page.evaluate(() => window.writeReceipt?.state)).toBe('outputLimit')
  await expect(conversation.locator('.ai-msg-assistant')).not.toHaveCount(0)
  assert.equal((await f.files.openFile(f.alice.token,fileId)).file.revision,initial)
})

test('native Word stops streamed DyOffice writing when the user edits the draft', { timeout: 90_000 }, async t => {
  const {f,popup,editor,fileId,initial,finish} = await openStreamedDshDraft(t)
  await editor.click()
  await popup.keyboard.insertText('人工补充')
  await finish()
  await expect.poll(() => f.page.evaluate(() => window.writeReceipt?.state)).toBe('conflict')
  await expect(editor).toContainText('人工补充')
  await expect(editor).not.toContainText('签到和交流')
  assert.equal((await f.files.openFile(f.alice.token,fileId)).file.revision,initial)
})

test('Word AI naming confirms an independent copy of the unsaved draft', {timeout:90000},async t=>{
  const f=await fixture(t),file=f.opened.file,marker='Quarterly review draft'
  await f.preferences.update(f.alice.token,{showAssistant:true})
  await f.context.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Test model'}],defaultId:'mock'}}))
  const requests=[]
  await f.context.route('**/api/v1/ai/turns',route=>{
    requests.push(route.request().postDataJSON())
    return route.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: {"text":"Quarterly review.docx"}\n\nevent: done\ndata: {}\n\n'})
  })
  await f.page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor=f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({timeout:45000})
  await editor.first().click()
  // The model names the document from its opening excerpt; this fixture is longer.
  await f.page.keyboard.press('Control+Home')
  await f.page.keyboard.insertText(marker)
  await f.page.keyboard.press('Enter')
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
  await f.page.getByRole('button',{name:'File',exact:true}).click()
  const namingButton=f.page.locator('.qa-name-with-ai')
  await expect(namingButton).toBeEnabled()
  // A background proof request must not consume the refusal intended for naming.
  const proofPath='**/api/v1/auth/session-proof',denyProof=route=>route.fulfill({status:503,json:{}})
  await f.page.route(proofPath,denyProof)
  try {
    await namingButton.click()
    await expect(f.page.getByText('Could not verify this workspace session. Your draft is still open.')).toBeVisible()
    assert.equal(requests.length,0)
  } finally {
    await f.page.unroute(proofPath,denyProof)
  }
  async function choose(name){
    await f.page.getByRole('button',{name:'File',exact:true}).click()
    const button=f.page.locator('.qa-name-with-ai')
    await expect(button).toBeEnabled()
    await button.click()
    const confirmation=f.page.getByRole('dialog',{name:'Save a copy to your workspace'})
    const input=confirmation.getByRole('textbox',{name:'File name'})
    await expect(input).toHaveValue('Quarterly review.docx')
    if(name!==null)await input.fill(name)
    await confirmation.getByRole('button',{name:name===null?'Cancel':'Save copy'}).click()
    await expect(confirmation).toHaveCount(0)
  }
  await choose(null)
  assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
  await choose('Reviewed quarterly notes')
  await expect.poll(async()=>(await f.files.listFiles(f.alice.token)).files.length).toBe(2)
  const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Reviewed quarterly notes.docx')
  assert.ok(copy)
  const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,copy.id,copy.revision))
  assert.ok((await archive.file('word/document.xml').async('string')).replace(/<[^>]+>/g,'').includes(marker))
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
  assert.equal(requests.length,2)
  for(const {modelId,request} of requests){
    assert.equal(modelId,'mock');assert.equal(request.format,'docx');assert.deepEqual(request.tools,[])
    assert.ok(request.messages[0].text.includes(marker))
  }
})

test('native DyOffice DOCX renders, edits, commits, refreshes and preserves unrelated original parts', { timeout: 120_000 }, async t => {
  const f = await fixture(t), errors = []
  const filePath = '/native-docx/?fileId=' + f.opened.file.fileId
  const cookie = token => ({ cookie: '__Host-dyoffice-session=' + token })
  assert.equal((await f.app.inject({ url: filePath })).statusCode,401)
  assert.equal((await f.app.inject({ url: filePath,headers: cookie(f.bob.token) })).statusCode,404)
  const html = await f.app.inject({ url: filePath,headers: cookie(f.alice.token) })
  assert.equal(html.statusCode,200)
  assert.deepEqual((await f.app.inject({ url: '/api/v1/capabilities',headers: cookie(f.alice.token) })).json(),{
    docx: 'editable',xlsx: 'unsupported',pptx: 'unsupported',pdf: 'unsupported',
    docImport: 'editable',dotImport: 'editable',hwpImport: 'editable',
    hwpxImport: 'editable',odtImport: 'editable',ottImport: 'editable',
  })
  assert.equal((await f.app.inject({ url: '/api/v1/files/' + f.opened.file.fileId,headers: cookie(f.alice.token) })).json().capabilities.docx,'editable')
  assert.equal(html.headers['cache-control'],'private, no-store')
  const asset = html.body.match(/src="([^"]+\.js)"/)[1]
  assert.equal((await f.app.inject({ url: asset })).statusCode,401)
  assert.equal((await f.app.inject({ url: asset,headers: cookie(f.alice.token) })).statusCode,200)
  assert.equal((await f.app.inject({ url: '/native-docx/src/editors/docs-entry.tsx',headers: cookie(f.alice.token) })).statusCode,404)
  assert.equal((await f.app.inject({ url: `/api/v1/files/${f.opened.file.fileId}/revisions/${f.opened.file.revision}`,headers: cookie(f.bob.token) })).statusCode,404)
  f.page.on('pageerror' ,error => errors.push(String(error)))
  const response = await f.page.goto(f.origin + '/native-docx/?fileId=' + f.opened.file.fileId)
  assert.equal(response.status(),200)
  const editor = f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({ timeout: 45_000 })
  const marker = 'Web native paragraph 2026'
  await editor.click()
  await f.page.keyboard.press('Control+End'); await f.page.keyboard.press('Enter'); await f.page.keyboard.type(marker)
  assert.ok((await editor.innerText()).includes(marker))
  await f.page.keyboard.press('Control+z')
  assert.ok(!(await editor.innerText()).includes(marker))
  await f.page.keyboard.press('Control+Shift+z')
  assert.ok((await editor.innerText()).includes(marker))
  await f.page.keyboard.press('Enter')
  await f.page.getByRole('button',{ name: 'Insert',exact: true }).click()
  await f.page.getByRole('button',{ name: 'Table',exact: true }).click()
  await f.page.locator('.table-picker-grid .table-cell').nth(11).click()
  const cell = editor.locator('table td').first()
  await cell.click(); await f.page.keyboard.type('Native table cell')
  assert.equal(await editor.locator('table tr').count(),2)
  await f.context.grantPermissions(['clipboard-read','clipboard-write'])
  await f.page.evaluate(() => navigator.clipboard.writeText(' 浏览器剪贴板'))
  await f.page.keyboard.press('Control+v')
  await expect(cell).toContainText('浏览器剪贴板')
  const committed = f.page.waitForResponse(reply => reply.url().endsWith('/commits') && reply.request().method() === 'POST' && reply.status() === 200)
  await f.page.keyboard.press('Control+s')
  await committed
  const opened = await f.files.openFile(f.alice.token,f.opened.file.fileId)
  assert.notEqual(opened.file.revision,f.opened.file.revision)
  const bytes = await f.files.readFile(f.alice.token,opened.file.fileId,opened.file.revision), archive = await JSZip.loadAsync(bytes)
  assert.ok((await archive.file('word/document.xml').async('string')).replace(/<[^>]+>/g,'').includes(marker))
  assert.ok((await archive.file('word/document.xml').async('string')).includes('Native table cell'))
  assert.ok((await archive.file('word/document.xml').async('string')).includes('浏览器剪贴板'))
  assert.equal(await archive.file('customXml/dyoffice-preserve.xml').async('string'),'<probe>Untouched custom part</probe>')
  await expectCleanPersistence(f.page)
  await f.page.getByRole('button',{ name: 'File',exact: true }).click()
  const savedDownload = f.page.getByRole('link',{ name: 'Download saved version',exact: true })
  await expect(savedDownload).toBeVisible()
  const [download] = await Promise.all([
    f.page.waitForEvent('download'),
    savedDownload.click(),
  ])
  assert.equal(download.suggestedFilename(),'native-roundtrip.docx')
  assert.deepEqual(await readFile(await download.path()),bytes)
  const history = await f.context.request.get(`${f.origin}/api/v1/files/${opened.file.fileId}/revisions`)
  assert.equal(history.status(),200)
  assert.equal((await history.json()).revisions.length,2)
  await expectCleanPersistence(f.page)
  await f.page.reload()
  await f.page.locator('.tiptap.doc-page').waitFor({ timeout: 45_000 })
  await expect(f.page.locator('.tiptap.doc-page')).toContainText(marker,{ timeout: 45_000 })
  await expect(f.page.locator('.tiptap.doc-page table')).toContainText('Native table cell')
  assert.deepEqual(errors,[])
})

test('native Word copies picture layout and original GIF across documents', {timeout:90000}, async t => {
  const f = await fixture(t), {page} = f, destination = f.opened.file
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64')
  const layout = {imageWidthPx:144,imageHeightPx:72,imageAlign:'center',imageWrap:'square-right'}
  const sourceBytes = Buffer.from(await saveDocx(await parseDocx(f.original), [{
    kind:'image',image:{base64:gif.toString('base64'),mime:'image/gif',widthPx:144,heightPx:72,align:'center',wrap:'square-right'},
  }]))
  const {file:source} = await importFile(f,f.alice.token,sourceBytes,'picture-source.docx')
  await f.context.grantPermissions(['clipboard-read','clipboard-write'],{origin:f.origin})
  await page.goto(f.origin+'/native-docx/?fileId='+source.fileId)
  const sourceImage = page.locator('.tiptap.doc-page img.doc-protected-img').first()
  await sourceImage.click({timeout:30000})
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard,'write',{configurable:true,value:async () => {
      delete navigator.clipboard.write
      throw new DOMException('Clipboard write denied','NotAllowedError')
    }})
  })
  await page.keyboard.press('ControlOrMeta+x')
  await expect.poll(() => page.evaluate(() => Object.hasOwn(navigator.clipboard,'write'))).toBe(false)
  await expect(sourceImage).toBeVisible()
  await page.keyboard.press('ControlOrMeta+c')
  const types = () => page.evaluate(async () => (await navigator.clipboard.read())[0]?.types ?? [])
  await expect.poll(types).toContain('image/png')
  assert.ok((await types()).includes('text/html'),'formatted image available for paste')
  const read = await page.evaluate(async () => {
    const item = (await navigator.clipboard.read())[0]
    const doc = new DOMParser().parseFromString(await (await item.getType('text/html')).text(),'text/html')
    const img = doc.querySelector('img')
    const bitmap = await createImageBitmap(await item.getType('image/png'))
    try {
      return {src:img?.getAttribute('src'),layout:JSON.parse(img?.getAttribute('data-image-meta') ?? 'null'),
        width:img?.width,height:img?.height,pixels:[bitmap.width,bitmap.height]}
    } finally { bitmap.close() }
  })
  assert.deepEqual(read,{src:'data:image/gif;base64,'+gif.toString('base64'),layout,width:144,height:72,pixels:[1,1]})
  await page.goto(f.origin+'/native-docx/?fileId='+destination.fileId)
  const editor = page.locator('.tiptap.doc-page[contenteditable="true"]').first()
  await editor.focus({timeout:30000})
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ControlOrMeta+v')
  const picture = editor.locator('[data-image-meta]').filter({has:page.locator('img.doc-protected-img')})
  await expect(picture).toHaveCount(1)
  assert.deepEqual(JSON.parse(await picture.getAttribute('data-image-meta')),layout)
  const saved = page.waitForResponse(r => r.url().endsWith('/commits') && r.ok())
  await page.keyboard.press('ControlOrMeta+s')
  await saved
  const {file} = await f.files.openFile(f.alice.token,destination.fileId)
  assert.notEqual(file.revision,destination.revision)
  const bytes = await f.files.readFile(f.alice.token,file.fileId,file.revision)
  const zip = await JSZip.loadAsync(bytes)
  const media = zip.file(/^word\/media\/.*\.gif$/i)
  assert.equal(media.length,1)
  assert.deepEqual(await media[0].async('nodebuffer'),gif)
  const block = (await parseDocx(bytes)).blocks.find(b => b.type === 'image')
  for (const [field,value] of Object.entries(layout)) assert.equal(block?.[field],value,field)
  await page.reload()
  await expect(picture).toBeVisible({timeout:30000})
  assert.deepEqual(JSON.parse(await picture.getAttribute('data-image-meta')),layout)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,destination.revision),f.original)

  await page.goto(f.origin+'/native-docx/?fileId='+source.fileId)
  await sourceImage.click({timeout:30000})
  await page.evaluate(() => navigator.clipboard.writeText('before cut'))
  await page.keyboard.press('ControlOrMeta+x')
  await expect(sourceImage).toHaveCount(0)
  assert.ok((await types()).includes('text/html'))
  assert.equal((await f.files.openFile(f.alice.token,source.fileId)).file.revision,source.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,source.fileId,source.revision),sourceBytes)
})

test('native Word saves a styled paragraph and an anchored review comment', {timeout:120_000}, async t => {
  const f = await fixture(t), {page} = f
  const original = await readFile(new URL('../../../shell/build/shell-new/blank.docx',import.meta.url))
  const {file} = await importFile(f,f.alice.token,original,'styled-review.docx')
  const title = 'F01 review heading', comment = 'Review the native heading before release.'
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const editor = page.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({timeout:45_000})
  await editor.click()
  await page.keyboard.type(title)
  await page.getByRole('button',{name:'Styles',exact:true}).click()
  await page.locator('.style-gallery-menu [data-style-id="Heading1"]').click()
  await expect(editor.getByRole('heading',{name:title,level:1})).toBeVisible()

  await page.getByRole('button',{name:'Review',exact:true}).click()
  await editor.getByRole('heading',{name:title,level:1}).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await expect.poll(()=>page.evaluate(()=>window.getSelection()?.toString())).toBe(title)
  await page.getByRole('button',{name:'New Comment',exact:true}).click()
  await page.getByPlaceholder('Type a comment…').fill(comment)
  await page.locator('.comment-compose').getByRole('button',{name:'Comment',exact:true}).click()
  const commentsPane = page.locator('.comments-pane')
  await expect(commentsPane.locator('.comment-text')).toHaveText(comment)

  const committed = page.waitForResponse(reply=>reply.url().endsWith('/commits')&&reply.request().method()==='POST'&&reply.status()===200)
  await page.keyboard.press('Control+s')
  await committed
  await expectCleanPersistence(page)
  const current = (await f.files.openFile(f.alice.token,file.fileId)).file
  assert.notEqual(current.revision,file.revision)
  await page.getByRole('button',{name:'File',exact:true}).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link',{name:'Download saved version',exact:true}).click(),
  ])
  const bytes = await readFile(await download.path())
  assert.deepEqual(bytes,await f.files.readFile(f.alice.token,file.fileId,current.revision))
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
  const archive = await JSZip.loadAsync(bytes)
  const commentsXml = await archive.file('word/comments.xml').async('string')
  assert.ok(commentsXml.includes(comment))
  assert.match(commentsXml,/w:author="alice"/)
  const commentId = commentsXml.match(/<w:comment\b[^>]*\bw:id="(\d+)"/)?.[1]
  assert.ok(commentId)
  const documentXml = await archive.file('word/document.xml').async('string')
  const headingXml = [...documentXml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)].find(([xml])=>xml.includes(title))?.[0]
  assert.ok(headingXml)
  assert.match(headingXml,/<w:pStyle\s+w:val="Heading1"/)
  const start = headingXml.indexOf(`<w:commentRangeStart w:id="${commentId}"`)
  const end = headingXml.indexOf(`<w:commentRangeEnd w:id="${commentId}"`)
  const content = headingXml.indexOf(title)
  assert.ok(start>=0&&start<content&&content<end,'comment must anchor the saved heading text')
  assert.ok(headingXml.includes(`<w:commentReference w:id="${commentId}"`))
  assert.match(await archive.file('word/_rels/document.xml.rels').async('string'),/Target="comments\.xml"/)
  assert.match(await archive.file('[Content_Types].xml').async('string'),/PartName="\/word\/comments\.xml"/)

  await page.reload()
  await expect(editor.getByRole('heading',{name:title,level:1})).toBeVisible({timeout:45_000})
  await page.locator('.ribbon-mode-split .mode-menu-wrap').getByRole('button',{name:'Show Comments',exact:true}).click()
  await page.getByRole('menuitemradio',{name:'List',exact:true}).click()
  await expect(commentsPane.locator('.comment-card')).toContainText(comment)
  await expect(commentsPane.locator('.comment-anchor')).toContainText(title)
})

test('native Word preserves modify-password protection across read-only open, edit and save',{timeout:120_000},async t=>{
  const f=await fixture(t),{page}=f
  const modifyPassword='Synthetic acceptance password'
  const document=await parseDocx(f.original)
  const originalBlocks=document.blocks.filter(block=>!block.hidden&&block.docxIndex!==null)
    .map(block=>({kind:'original',docxIndex:block.docxIndex}))
  const original=Buffer.from(await saveDocx(document,originalBlocks,{
    writeProtection:await hashProtectionPassword(modifyPassword,1000),
  }))
  const {file}=await importFile(f,f.alice.token,original,'write-protected.docx')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
  const dialog=page.getByRole('dialog').filter({hasText:'Write-Protected'})
  const editor=page.locator('.tiptap.doc-page')
  await expect(dialog).toBeVisible({timeout:45000})
  await dialog.locator('input').fill('Incorrect fixture password')
  await dialog.getByRole('button',{name:'OK',exact:true}).click()
  await expect(dialog.getByText('The password is incorrect. Try again.')).toBeVisible()
  await dialog.getByRole('button',{name:'Open Read-Only',exact:true}).click()
  await expect(editor).toHaveAttribute('contenteditable','false')
  await editor.click()
  await page.keyboard.type('This edit must be blocked')
  await expect(editor).not.toContainText('This edit must be blocked')
  await expect(page.getByRole('button',{name:/^Save \(/})).toBeDisabled()
  assert.equal(await revision(),file.revision)
  await page.getByRole('button',{name:'File',exact:true}).click()
  const [download]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link',{name:'Download saved version',exact:true}).click(),
  ])
  assert.deepEqual(await readFile(await download.path()),original)

  await page.reload()
  await expect(dialog).toBeVisible({timeout:45000})
  await dialog.locator('input').fill(modifyPassword)
  await dialog.getByRole('button',{name:'OK',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await expect(editor).toHaveAttribute('contenteditable','true')
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  const marker='The authorized edit survived the save.'
  await page.keyboard.type(marker)
  await expect(editor).toContainText(marker)
  const committed=page.waitForResponse(reply=>reply.url().endsWith('/commits')&&reply.request().method()==='POST'&&reply.status()===200)
  await page.keyboard.press('Control+s')
  await committed
  await expectCleanPersistence(page)
  const savedRevision=await revision()
  assert.notEqual(savedRevision,file.revision)
  const saved=await f.files.readFile(f.alice.token,file.fileId,savedRevision)
  const [before,after]=await Promise.all([JSZip.loadAsync(original),JSZip.loadAsync(saved)])
  const protection=(zip)=>zip.file('word/settings.xml').async('string').then(xml=>xml.match(/<w:writeProtection\b[^>]*\/>/)?.[0])
  const expected=await protection(before)
  assert.ok(expected)
  assert.equal(await protection(after),expected)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
  await page.reload()
  await expect(dialog).toBeVisible({timeout:45000})
  await dialog.getByRole('button',{name:'Open Read-Only',exact:true}).click()
  await expect(editor).toHaveAttribute('contenteditable','false')
  await expect(editor).toContainText(marker)
})

test('editing during a delayed native save keeps the newer draft dirty and saves a later child revision', { timeout: 120_000 },async t => {
  const diagnostic = phaseDiagnostics(t.signal)
  t.after(() => diagnostic.dispose())
  try {
  let requestDiagnostic, commitPath
  // Pause the real authenticated server reply after the commit, without a
  // Chromium route.fetch/fulfill replay of the TLS request or its response.
  const held = holdFirstResponseEnd(
    req => req.method === 'POST' && commitPath !== undefined && req.url === commitPath,
    status => { diagnostic.count('commit-response-held'); diagnostic.status(status) },
  )
  const f = await fixture(t, {
    beforeCleanup() { requestDiagnostic?.beginCleanup(); held.release() },
    beforeHttpRequest(req,res) {
      if (held.intercept(req,res)) diagnostic.count('commit-request')
    },
  })
  f.page.on('pageerror', () => diagnostic.count('pageerror'))
  requestDiagnostic = observeFirstRequest(f.page, diagnostic, {signal: t.signal})
  t.after(() => requestDiagnostic.dispose())
  diagnostic.stage('open')
  await f.page.goto(f.origin + '/native-docx/?fileId=' + f.opened.file.fileId)
  const editor = f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  diagnostic.stage('editor-ready')
  await editor.waitFor({ timeout: 45_000 })
  diagnostic.stage('type-first')
  await editor.click(); await f.page.keyboard.press('Control+End'); await f.page.keyboard.press('Enter'); await f.page.keyboard.type('Captured snapshot')
  commitPath = '/api/v1/files/' + f.opened.file.fileId + '/commits'
  const matchesCommit = request => request.method() === 'POST' && request.url() === f.origin + commitPath
  let firstRequest
  const watch = request => {
    if (!matchesCommit(request)) return
    firstRequest = request
    requestDiagnostic.watch(request)
    f.page.off('request',watch)
  }
  f.page.on('request',watch)
  t.after(() => f.page.off('request',watch))
  diagnostic.stage('first-save-key')
  await f.page.keyboard.press('Control+s')
  diagnostic.stage('first-commit-wait')
  assert.equal(await held.started,200)
  assert.ok(firstRequest)
  assert.equal(firstRequest.postDataJSON().baseRevision,f.opened.file.revision)
  diagnostic.stage('edit-newer')
  await editor.click(); await f.page.keyboard.press('Control+End'); await f.page.keyboard.press('Enter'); await f.page.keyboard.type('Newer unsaved draft')
  diagnostic.stage('read-first')
  const firstRef = await f.files.openFile(f.alice.token,f.opened.file.fileId)
  assert.notEqual(firstRef.file.revision,f.opened.file.revision)
  const firstZip = await JSZip.loadAsync(await f.files.readFile(f.alice.token,firstRef.file.fileId,firstRef.file.revision))
  const firstXml = await firstZip.file('word/document.xml').async('string')
  assert.ok(firstXml.includes('Captured snapshot'))
  assert.ok(!firstXml.includes('Newer unsaved draft'))
  // Wait for that exact response and check the native draft still remains
  // dirty after settlement before observing save two.
  const firstResponse = f.page.waitForResponse(reply => reply.request() === firstRequest && reply.status() === 200)
  diagnostic.stage('release')
  held.release()
  diagnostic.stage('first-response-wait')
  const releasedResponse = await firstResponse
  diagnostic.stage('first-response-finished')
  try {
    assert.equal(await requestDiagnostic.finished(releasedResponse),null)
  } catch (error) {
    // Chromium can report an abort for the held response after the editor has
    // consumed its receipt. Require that same receipt to settle the draft.
    if (firstRequest.failure()?.errorText !== 'net::ERR_ABORTED') throw error
    const state = f.page.locator('.dyoffice-docs-persistence-state')
    const acknowledged = await expect.poll(() => state.evaluate(element =>
      element.textContent === 'Unsaved' && element.getAttribute('data-native-save') === 'incomplete' &&
      (element.getAttribute('data-incomplete-reasons') ?? '').split(',').includes('document'),
    undefined,{ timeout: 500 }),{ timeout: 3000 }).toBe(true).then(() => true,() => false)
    console.error('first-native-save-receipt',JSON.stringify({acknowledged}))
    if (!acknowledged) throw error
  }
  diagnostic.stage('native-incomplete')
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-native-save','incomplete')
  diagnostic.stage('native-dirty')
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
  diagnostic.stage('dirty-assert')
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveText('Unsaved',{ timeout: 15_000 })
  await expect(f.page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-incomplete-reasons',/(^|,)document(,|$)/)
  await expect(editor).toContainText('Newer unsaved draft')
  diagnostic.stage('second-save-wait')
  const next = f.page.waitForResponse(reply => matchesCommit(reply.request()) && reply.request() !== firstRequest && reply.status() === 200)
  await f.page.keyboard.press('Control+s')
  const latestResponse = await next
  assert.equal(latestResponse.request().postDataJSON().baseRevision,firstRef.file.revision)
  diagnostic.stage('read-final')
  const current = await f.files.openFile(f.alice.token,f.opened.file.fileId)
  assert.notEqual(current.file.revision,firstRef.file.revision)
  const currentZip = await JSZip.loadAsync(await f.files.readFile(f.alice.token,current.file.fileId,current.file.revision))
  assert.ok((await currentZip.file('word/document.xml').async('string')).includes('Newer unsaved draft'))
  await expectCleanPersistence(f.page)
  diagnostic.stage('complete')
  } catch (error) { diagnostic.report(); throw error }
})

test('native editor preserves unsaved text and becomes read only after another tab takes over', { timeout: 120_000 },async t => {
  const f = await fixture(t), path = f.origin + '/native-docx/?fileId=' + f.opened.file.fileId
  await f.page.goto(path)
  const editor = f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({ timeout: 45_000 })
  await editor.click(); await f.page.keyboard.press('Control+End'); await f.page.keyboard.type('Unsaved first tab')
  const second = await f.context.newPage()
  await second.goto(path)
  await expect(second.getByRole('button',{ name: 'Take over editing' })).toBeVisible({ timeout: 45_000 })
  await expect(second.locator('.tiptap.doc-page')).toHaveAttribute('contenteditable','false')
  try {
  await second.getByRole('button',{ name: 'Take over editing' }).click()
  } catch(error) {
    const state=await second.evaluate(()=>{
      const button=document.querySelector('[data-takeover-blockers]')
      const allowed=new Set(['loading','no-handle','taking-over','downloading','dirty','local-busy','host-unknown','host-saving'])
      return {present:!!button,disabled:button instanceof HTMLButtonElement?button.disabled:null,blockers:(button?.getAttribute('data-takeover-blockers')??'').split(',').filter(value=>allowed.has(value))}
    }).catch(()=>({unavailable:true}))
    console.error('takeover-state',JSON.stringify(state))
    throw error
  }
  await expect(second.locator('.tiptap.doc-page')).toHaveAttribute('contenteditable','true')
  await f.page.bringToFront()
  await expect(f.page.locator('.tiptap.doc-page')).toHaveAttribute('contenteditable','false',{ timeout: 25_000 })
  await expect(f.page.locator('.tiptap.doc-page')).toContainText('Unsaved first tab')
  assert.equal((await f.files.openFile(f.alice.token,f.opened.file.fileId)).file.revision,f.opened.file.revision)
})

test('native lost-response warning keeps the draft until the original commit receipt is confirmed', { timeout: 120_000 },async t => {
  const f = await fixture(t)
  await withInputDiagnostics(f.page, async () => {
  await f.page.goto(f.origin + '/native-docx/?fileId=' + f.opened.file.fileId)
  const editor = f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  await editor.waitFor({ timeout: 45_000 })
  await editor.click(); await f.page.keyboard.press('Control+End'); await f.page.keyboard.type('Lost response native draft')
  const commits = []; let drop = true
  await f.page.route('**/commits',async route => {
    commits.push(route.request().postDataJSON())
    if (!drop) return route.continue()
    drop = false
    await route.fetch(); await route.abort('failed')
  })
  await f.page.keyboard.press('Control+s')
  await expect(f.page.getByRole('button',{ name: 'Confirm save outcome' })).toBeVisible({ timeout: 15_000 })
  await expect(editor).toContainText('Lost response native draft')
  const current = await f.files.openFile(f.alice.token,f.opened.file.fileId)
  assert.notEqual(current.file.revision,f.opened.file.revision)
  await f.page.getByRole('button',{ name: 'Confirm save outcome' }).click()
  await expect(f.page.getByRole('button',{ name: 'Confirm save outcome' })).toHaveCount(0)
  assert.deepEqual(commits[1],commits[0])
  assert.equal((await f.files.openFile(f.alice.token,f.opened.file.fileId)).file.revision,current.file.revision)
  })
})

test('native Word preserves the unsaved draft through an offline save and reconnect, then retries a canceled download', {timeout:120_000},async t=>{
  let downloadPath,downloadResponse
  const interrupted=holdFirstResponseEnd(req=>req.method==='GET'&&req.url===downloadPath,()=>downloadResponse.flushHeaders())
  const f=await fixture(t,{
    beforeCleanup:interrupted.release,
    beforeHttpRequest(req,res){if(interrupted.intercept(req,res))downloadResponse=res},
  })
  const {fileId,revision}=f.opened.file
  const head=async()=>(await f.files.openFile(f.alice.token,fileId)).file.revision
  const marker='Draft saved after reconnect'
  await f.page.goto(f.origin+'/native-docx/?fileId='+fileId)
  const editor=f.page.locator('.tiptap.doc-page[contenteditable="true"]')
  const status=f.page.locator('.dyoffice-docs-persistence-state')
  await editor.click()
  await f.page.keyboard.press('Control+End')
  await f.page.keyboard.type(marker)
  await expect(status).toHaveAttribute('data-dirty','true')
  await f.context.setOffline(true)
  try{
    const failed=f.page.waitForEvent('requestfailed',{predicate:request=>request.method()==='POST'&&request.url().endsWith(`/files/${fileId}/uploads`),timeout:15000})
    await f.page.keyboard.press('Control+s')
    assert.match((await failed).failure()?.errorText??'',/ERR_INTERNET_DISCONNECTED/)
    await expect(status).toHaveAttribute('data-native-save','incomplete')
    await expect(status).toHaveAttribute('data-dirty','true')
    await expect(editor).toContainText(marker)
    assert.equal(await head(),revision)
  }finally{await f.context.setOffline(false)}
  const committed=f.page.waitForResponse(response=>response.url().endsWith(`/files/${fileId}/commits`)&&response.request().method()==='POST'&&response.ok(),{timeout:30000})
  await f.page.keyboard.press('Control+s')
  await committed
  await expectCleanPersistence(f.page)
  const savedRevision=await head()
  assert.notEqual(savedRevision,revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,fileId,revision),f.original)
  downloadPath=`/api/v1/files/${fileId}/content?revision=${savedRevision}&download=1`
  const fileMenu=f.page.getByRole('button',{name:'File',exact:true})
  const downloadLink=f.page.getByRole('link',{name:'Download saved version',exact:true})
  await fileMenu.click()
  await expect(downloadLink).toHaveAttribute('href',downloadPath)
  const canceled=f.page.waitForEvent('download',{timeout:15000})
  await downloadLink.click()
  const first=await canceled
  assert.equal(await interrupted.started,200)
  await first.cancel()
  assert.equal(await first.failure(),'canceled')
  interrupted.release()
  await expectCleanPersistence(f.page)
  await f.page.keyboard.press('Escape')
  await fileMenu.click()
  const retried=f.page.waitForEvent('download',{timeout:15000})
  await downloadLink.click()
  const savedBytes=await f.files.readFile(f.alice.token,fileId,savedRevision)
  assert.deepEqual(await readFile(await (await retried).path()),savedBytes)
  assert.equal(await head(),savedRevision)
  await f.page.reload()
  await expect(f.page.locator('.tiptap.doc-page')).toContainText(marker,{timeout:45000})
})

// The total deadline covers database setup and three actual server processes.
test('actual server entry serves built native DOCX without a format flag and rejects invalid storage settings', { timeout: 60_000 },async t => {
  const { spawn,execFile } = await import('node:child_process')
  const { once } = await import('node:events'), { promisify } = await import('node:util')
  const f = await fileFixture(t), opened = await importFile(f,f.alice.token,await docxBytes())
  const cwd = fileURLToPath(new URL('../../',import.meta.url))
  const env = { ...process.env,NODE_ENV: 'development',DYOFFICE_AUTH_MODE: 'local',DYOFFICE_DATABASE_URL: '',DYOFFICE_AUTH_DATABASE_URL: f.urls.auth,DYOFFICE_BUSINESS_DATABASE_URL: f.urls.business,DYOFFICE_DEPLOYMENT_ID: f.deploymentId,DYOFFICE_ORIGIN: 'https://office.example',DYOFFICE_CSRF_KEY: f.csrfKey,DYOFFICE_USER_TOKEN: '',DYOFFICE_ADMIN_TOKEN: '',DYOFFICE_OBJECT_STORE: 'local-dev',DYOFFICE_OBJECT_DIRECTORY: f.directory,DYOFFICE_NATIVE_DOCX_DIRECTORY: '',PORT: '0',HOST: '127.0.0.1' }
  const child = spawn(process.execPath,['--import','tsx','server/index.mjs'],{ cwd,env,stdio: ['ignore','pipe','pipe'] })
  f.cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child,'exit') } })
  const exited = once(child,'exit')
  const [output] = await Promise.race([once(child.stdout,'data'),exited.then(() => { throw new Error('Native entry exited before startup') })])
  const address = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(address)
  const path = address + '/native-docx/?fileId=' + opened.file.fileId, headers = { cookie: '__Host-dyoffice-session=' + f.alice.token }
  assert.equal((await fetch(path)).status,401)
  assert.equal((await fetch(path,{ headers })).status,200)
  assert.equal((await (await fetch(address + '/api/v1/capabilities',{ headers })).json()).docx,'editable')
  child.kill('SIGTERM'); assert.deepEqual(await exited,[0,null])
  for (const invalid of [{ DYOFFICE_OBJECT_STORE: 'invalid' },{ DYOFFICE_OBJECT_DIRECTORY: '' }]) {
    await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx','server/index.mjs'],{ cwd,env: { ...env,...invalid },timeout: 10000 }),error => {
      assert.equal(error.code,1)
      assert.equal(error.stderr.includes(f.urls.auth),false)
      return true
    })
  }
})

test('page-color edits during a delayed native commit remain dirty and persist on the next save', { timeout: 120_000 },async t => {
  const f = await fixture(t)
  await f.page.goto(f.origin + '/native-docx/?fileId=' + f.opened.file.fileId)
  await f.page.locator('.tiptap.doc-page[contenteditable="true"]').waitFor({ timeout: 45_000 })
  let reached, release, first = true
  const started = new Promise(resolve => { reached = resolve }), gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  await f.page.route('**/commits',async route => {
    if (!first) return route.continue()
    first = false
    const response = await route.fetch()
    reached(); await gate; await route.fulfill({ response })
  })
  await f.page.keyboard.press('Control+s'); await started
  await f.page.getByRole('button',{ name: 'Design',exact: true }).click()
  await f.page.getByRole('button',{ name: 'Page Color',exact: true }).click()
  await f.page.getByRole('gridcell',{ name: 'Red',exact: true }).click()
  release()
  const persistence = f.page.locator('.dyoffice-docs-persistence-state')
  await expect(persistence).toHaveText('Unsaved')
  await expect(persistence).toHaveAttribute('data-native-save','incomplete')
  await expect(persistence).toHaveAttribute('data-dirty','true')
  await expect(persistence).toHaveAttribute('data-incomplete-reasons',/(^|,)metadata:pageColorDirty(,|$)/)
  await expect(f.page.locator('.doc-zoom').first()).toHaveCSS('--page-bg','#FF0000')
  const next = f.page.waitForResponse(reply => reply.url().endsWith('/commits') && reply.status() === 200)
  await f.page.keyboard.press('Control+s'); await next
  await expectCleanPersistence(f.page)
  const current = await f.files.openFile(f.alice.token,f.opened.file.fileId)
  const zip = await JSZip.loadAsync(await f.files.readFile(f.alice.token,current.file.fileId,current.file.revision))
  assert.match(await zip.file('word/document.xml').async('string'),/w:background[^>]*w:color="FF0000"/)
  await f.page.reload()
  await expect(f.page.locator('.doc-zoom').first()).toHaveCSS('--page-bg','#FF0000',{ timeout: 45_000 })
})

for (const theme of ['light', 'dark']) test(`Word saves and downloads the authored page color with the ${theme} UI theme`, { timeout: 120_000 }, async t => {
  const f = await fixture(t)
  await f.preferences.update(f.alice.token, { theme })
  await f.page.goto(f.origin + '/native-docx/?fileId=' + f.opened.file.fileId)
  await expect(f.page.locator('html')).toHaveAttribute('data-theme', theme)
  await f.page.locator('.tiptap.doc-page[contenteditable="true"]').waitFor({ timeout: 45_000 })
  await expectCleanPersistence(f.page)
  await f.page.getByRole('button', { name: 'Design', exact: true }).click()
  await f.page.getByRole('button', { name: 'Page Color', exact: true }).click()
  await f.page.getByRole('gridcell', { name: 'Red', exact: true }).click()
  await expect(f.page.locator('.doc-zoom').first()).toHaveCSS('--page-bg', '#FF0000')
  const persistence = f.page.locator('.dyoffice-docs-persistence-state')
  await expect(persistence).toHaveText('Unsaved')
  await expect(persistence).toHaveAttribute('data-dirty', 'true')
  assert.equal((await f.files.openFile(f.alice.token, f.opened.file.fileId)).file.revision, f.opened.file.revision)
  const committed = f.page.waitForResponse(reply => reply.url().endsWith('/commits') && reply.status() === 200)
  await f.page.keyboard.press('Control+s'); await committed
  await expectCleanPersistence(f.page)
  const current = await f.files.openFile(f.alice.token, f.opened.file.fileId)
  assert.notEqual(current.file.revision, f.opened.file.revision)
  const bytes = await f.files.readFile(f.alice.token, current.file.fileId, current.file.revision)
  await f.page.getByRole('button', { name: 'File', exact: true }).click()
  const [download] = await Promise.all([
    f.page.waitForEvent('download'),
    f.page.getByRole('link', { name: 'Download saved version', exact: true }).click(),
  ])
  const downloadedBytes = await readFile(await download.path())
  assert.deepEqual(downloadedBytes, bytes)
  const zip = await JSZip.loadAsync(downloadedBytes)
  assert.match(await zip.file('word/document.xml').async('string'), /w:background[^>]*w:color="FF0000"/)
  assert.equal(await zip.file('customXml/dyoffice-preserve.xml').async('string'), '<probe>Untouched custom part</probe>')
  await f.page.reload()
  await expect(f.page.locator('.doc-zoom').first()).toHaveCSS('--page-bg', '#FF0000', { timeout: 45_000 })
  await expectCleanPersistence(f.page)
})


test('Web Word sets a modify password independently of the open password',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const {fileId,revision}=f.opened.file
  await page.goto(f.origin+'/native-docx/?fileId='+fileId)
  await expect(page.locator('.tiptap.doc-page[contenteditable="true"]').first()).toBeVisible({timeout:45000})
  await page.getByRole('button',{name:'Review',exact:true}).click()
  await page.getByRole('button',{name:'Protect Document',exact:true}).click()
  const dialog=page.locator('.protect-dialog')
  await expect(dialog).toBeVisible()
  const openPassword=dialog.locator('label.fld').filter({hasText:'Password to open this document'}).locator('input')
  await expect(openPassword).toBeVisible()
  await expect(openPassword).toHaveValue('')
  const modifyPassword=dialog.locator('.fld-row').filter({hasText:'Password to modify this document'})
  await modifyPassword.locator('label.fld').filter({hasText:'Password to modify this document'}).locator('input').fill('Synthetic Web protection')
  await modifyPassword.locator('label.fld').filter({hasText:'Confirm password'}).locator('input').fill('Synthetic Web protection')
  await dialog.getByRole('button',{name:'OK',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await page.keyboard.press('Control+s')
  const head=async()=>(await f.files.openFile(f.alice.token,fileId)).file.revision
  await expect.poll(head,{timeout:30000}).not.toBe(revision)
  assert.equal((await f.files.openFile(f.alice.token,fileId)).documentPasswordProtected,undefined)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,fileId,await head()))
  assert.match(await saved.file('word/settings.xml').async('string'),/<w:writeProtection\b/)
})

test('Ctrl+S names an untitled Word document from its first paragraph', {timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const bytes=await readFile(new URL('../../../shell/build/shell-new/blank.docx',import.meta.url))
 const upload=await f.files.stageUpload(f.alice.token,{name:'未命名.docx',size:bytes.length,autoName:true})
 await f.files.receiveUpload(f.alice.token,upload.uploadId,bytes)
 const {file}=await f.files.finishUpload(f.alice.token,upload.uploadId)
 await page.goto(f.origin+'/native-docx/?fileId='+file.fileId)
 const editor=page.locator('.tiptap.doc-page[contenteditable="true"]').first()
 await editor.click({timeout:45000});await page.keyboard.insertText('文'.repeat(37)+'\u2066季📊末')
 const dialogs=[]
 page.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.dismiss()})
 assert.equal(await page.evaluate(()=>window.dyofficeEditorCanClose()),false)
 assert.equal(dialogs.pop(),'Save changes to “未命名.docx” before closing? Cancel to keep this tab open.')
 const rename=page.waitForRequest(r=>r.url().endsWith('/auto-name'))
 let resumeName
 const nameGate=new Promise(resolve=>{resumeName=resolve})
 await page.route('**/auto-name',async route=>{await nameGate;await route.continue()})
 await page.keyboard.press('Control+s')
 await rename
 try {
   await expect(page.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-native-save','pending')
   await page.evaluate(()=>{
     window.closeAfterSave=window.dyofficeEditorCanClose()
   })
 } finally {resumeName()}
 assert.equal(await page.evaluate(()=>window.closeAfterSave),true)
 assert.deepEqual(dialogs,[])
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,file.fileId)).name,{timeout:10000}).toBe('文'.repeat(37)+' 季📊.docx')
 const saved=await f.files.openFile(f.alice.token,file.fileId)
 const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,saved.file.revision))
 assert.match(await archive.file('word/document.xml').async('string'),/季📊末/)
 await expect(page.locator('.qa-btn.qa-name-with-ai')).toHaveCount(0)
 assert.equal(await page.evaluate(()=>window.dyofficeEditorDispose()),true)
})
