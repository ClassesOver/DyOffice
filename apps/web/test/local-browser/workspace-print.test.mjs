import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {expect} from '@playwright/test'
import {PDFDocument} from 'pdf-lib'
import {loadPdfium} from '../../../../packages/pdf2docx/tests/helpers/wasm.ts'
import {buildMultilingualPdf,buildTablePdf} from '../../../../packages/pdf2docx/tests/helpers/fixtures.ts'
import * as CFB from 'cfb'
import JSZip from 'jszip'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {docxBytes,fileFixture,importFile} from '../helpers/files.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {accountAction,settingsTab} from '../helpers/workspace-ui.mjs'
import {password} from '../helpers/identity.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'
import {buildLocalApp} from '../../server/src/app.ts'
import {createCsrfService,SESSION_COOKIE} from '../../server/src/modules/auth/csrf.ts'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'

const built=Boolean(process.env.DYOFFICE_TEST_OFFICE_ASSETS||(
 process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY&&process.env.DYOFFICE_TEST_NATIVE_DOCS_DIST&&
 process.env.DYOFFICE_TEST_SHEETS_DIST&&process.env.DYOFFICE_TEST_SLIDES_DIST&&process.env.DYOFFICE_TEST_NATIVE_PDF_DIST
))

const workbookImportWasi=process.env.DYOFFICE_TEST_XLSX_WASI_REFRESH_RUNNER
test('workspace Sheets imports text into a selection and saves a review thread with both authors',{skip:!built,timeout:150000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+10
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false,csvImportLimitMb:64})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...sheets})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const bytes=await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url))
 const {file}=await importFile(f,f.alice.token,bytes,'text-import.xlsx')
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 const editor=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`),html=editor.locator('html')
 await expect(html).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await html.evaluate(()=>window.desktopApi.getCsvImportLimit()),64)
 await editor.getByRole('button',{name:'Insert',exact:true}).click()
 await editor.getByRole('button',{name:/New Comment/}).click()
 const pane=editor.locator('.threaded-comments-pane')
 const composer=pane.getByPlaceholder('Start a conversation')
 await composer.fill('请核对导入结果')
 await composer.evaluate(input=>{
  input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,isComposing:true}))
 })
 await expect(composer).toHaveValue('请核对导入结果')
 await composer.evaluate(input=>{
  input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))
 })
 await expect(composer).toHaveValue('请核对导入结果')
 await composer.press('Control+Enter')
 await expect(pane.locator('.tc-author')).toHaveText('alice')
 const tab=page.getByRole('tab',{name:'text-import.xlsx',exact:true})
 await page.getByRole('tab',{name:'首页',exact:true}).click()
 await accountAction(page,'个人设置')
 const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
 await settingsTab(settings,'通用偏好')
 const limit=settings.getByLabel('CSV 导入上限',{exact:true})
 await expect(limit).toHaveValue('64')
 await limit.selectOption('128')
 await settings.getByLabel('文档作者',{exact:true}).fill('Workspace reviewer')
 await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
 await expect(settings).toContainText('个人偏好已保存')
 await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
 await tab.click()
 assert.equal(await html.evaluate(()=>window.desktopApi.getCsvImportLimit()),128)
 assert.equal(await html.evaluate(()=>window.desktopApi.getUserDisplayName()),'Workspace reviewer')
 await pane.getByPlaceholder('Reply…').fill('Import reviewed')
 await pane.getByRole('button',{name:'Reply',exact:true}).click()
 await expect(pane.locator('.tc-author')).toHaveText(['alice','Workspace reviewer'])
 await pane.locator('.tc-close').click()
 await editor.getByRole('button',{name:'Data',exact:true}).click()
 const activate=cell=>html.evaluate((_node,cell)=>{window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange(cell).activate()},cell)
 const values=cells=>html.evaluate((_node,cells)=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return sheet&&cells.map(cell=>sheet.getRange(cell).getValue())
 },cells)
 async function importText(name,text){
  const chooser=page.waitForEvent('filechooser')
  await editor.getByRole('button',{name:'From Text/CSV',exact:true}).click()
  await (await chooser).setFiles({name,mimeType:'text/plain',buffer:Buffer.from(text)})
 }
 await activate('B2')
 const cells=['B2','B3','C3','D3','B4']
 const formula=()=>html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B2').getFormula())
 // The editor can be ready before the formula engine replaces the stale cached value.
 const before=[25,null,null,null,null]
 await expect.poll(()=>values(cells)).toEqual(before)
 assert.equal(await formula(),'=A2*2')
 await importText('too-many-cells.csv',Array(501).fill(Array(101).fill('text').join(',')).join('\n'))
 await expect(editor.locator('.workbook-status')).toContainText('over 50,000 cells')
 assert.deepEqual(await values(cells),before)
 const csv='Name,Count,Code\r\n"With, comma",42,007\r\n=1+2,9,k'
 await importText('selected.csv',csv)
 const imported=['Name','With, comma',42,'007','=1+2']
 await expect.poll(()=>values(cells)).toEqual(imported)
 assert.equal(await formula(),'')
 await editor.getByRole('button',{name:'Undo',exact:true}).first().click()
 await expect.poll(()=>values(cells)).toEqual(before)
 assert.equal(await formula(),'=A2*2')
 await activate('B2')
 await importText('selected.csv',csv)
 await expect.poll(()=>values(cells)).toEqual(imported)
 await activate('J17')
 await importText('notes.TSV','Name\tCount\nA, B, C, D, E\t57')
 await expect.poll(()=>values(['J18','K18'])).toEqual(['A, B, C, D, E',57])
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await tab.focus()
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await head()))
 const persons=await zip.file('xl/persons/person.xml').async('string')
 const thread=await zip.file('xl/threadedComments/threadedComment1.xml').async('string')
 const savedAuthors=await page.evaluate(([persons,thread])=>{
  const elements=(xml,name)=>Array.from(new DOMParser().parseFromString(xml,'application/xml').getElementsByTagNameNS('*',name))
  const names=new Map(elements(persons,'person').map(el=>[el.getAttribute('id'),el.getAttribute('displayName')]))
  return Object.fromEntries(elements(thread,'threadedComment').map(el=>[el.textContent.trim(),names.get(el.getAttribute('personId'))]))
 },[persons,thread])
 assert.equal(savedAuthors['请核对导入结果'],'alice')
 assert.equal(savedAuthors['Import reviewed'],'Workspace reviewer')
 const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
 assert.match(xml,/<c\b[^>]*\br="C3"[^>]*>\s*<v>42<\/v>/)
 assert.match(xml,/<c\b[^>]*\br="K18"[^>]*>\s*<v>57<\/v>/)
 await page.reload()
 await expect.poll(()=>values(cells),{timeout:30000}).toEqual(imported)
 await expect.poll(()=>values(['J18','K18'])).toEqual(['A, B, C, D, E',57])
})

async function renameSpreadsheetTab(page,tab,stem,extension){
 await tab.dblclick()
 const input=page.locator('.tab-rename-input')
 await input.fill(stem)
 await input.press('Enter')
 const name=stem+'.'+extension
 const renamed=page.getByRole('tab',{name,exact:true})
 await expect(renamed).toBeVisible()
 return renamed
}

async function checkSavedTabDownload(page,tab,name,expected){
 await tab.click({button:'right'})
 const [download]=await Promise.all([
  page.waitForEvent('download',{timeout:10000}),
  page.getByRole('menuitem',{name:'下载已保存文件',exact:true}).click(),
 ])
 assert.equal(download.suggestedFilename(),name)
 assert.deepEqual(await readFile(await download.path()),expected)
}

test('workspace opens and saves CSV with its original name and supports XLSX copies and AI CSV creation',{skip:!built,timeout:210000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+11
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:true,showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...sheets})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.getByRole('treeitem',{name:/My files|个人文件/i}).first().click()
 await page.getByRole('button',{name:/^(打开本地文件|Open local files?)/i}).click()
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 const picker=upload.locator('input[type=file]')
 await expect(picker).toHaveAttribute('accept',/(?:^|,)\.csv(?:,|$)/)
 const original=Buffer.from('sep=|\rName|Code\rAlpha|007\r')
 await picker.setInputFiles({name:'Ledger.CSV',mimeType:'text/csv',buffer:original})
 await upload.getByRole('button',{name:'开始上传（1）',exact:true}).click()
 await expect(upload).toContainText('已完成 1',{timeout:60000})
 await upload.getByRole('button',{name:'完成',exact:true}).click()
 const token=f.alice.token
 const [file]= (await f.files.listFiles(token)).files
 assert.equal(file.name,'Ledger.CSV')
 assert.equal(file.format,'csv')
 const tab=page.getByRole('tab',{name:'Ledger.CSV',exact:true})
 const frame=page.frameLocator(`iframe[data-document-id="${file.id}"]`)
 const workbook=frame.locator('html')
 await expect(workbook).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const values=()=>workbook.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return sheet&&['A1','A2','B2'].map(cell=>sheet.getRange(cell).getValue())
 })
 await expect.poll(values).toEqual(['Name','Alpha','007'])
 await workbook.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue('Beta'))
 await expect.poll(values).toEqual(['Name','Beta','007'])
 await checkSavedTabDownload(page,tab,file.name,original)
 const head=async()=>(await f.files.openFile(token,file.id)).file.revision
 const workspace=createWorkspaceService(f.transactions)
 const exports=await workspace.createFolder(token,{name:'Exports',parentId:null})
 await tab.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const csvCopyDialog=frame.getByRole('dialog',{name:'Save a copy to your workspace'})
 await csvCopyDialog.getByLabel('File format',{exact:true}).selectOption('csv')
 await expect(csvCopyDialog).toContainText('CSV saves the current sheet')
 await csvCopyDialog.getByLabel('File name').fill('Ledger values.csv')
 await csvCopyDialog.getByRole('combobox',{name:'Folder',exact:true}).selectOption(exports.id)
 const finishes=[]
 let published
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(finishes.length===2){
   const response=await route.fetch()
   const result=await response.json()
   return route.fulfill({response,json:{...result,file:{...result.file,sha256:'0'.repeat(64)}}})
  }
  if(finishes.length!==1)return route.continue()
  const reply=await route.fetch()
  assert.ok(reply.ok());published=(await reply.json()).file
  await route.abort()
 })
 await csvCopyDialog.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirmCopy=frame.getByRole('button',{name:'Confirm copy save',exact:true})
 await expect(confirmCopy).toBeEnabled()
 const [closePrompt]=await Promise.all([
  page.waitForEvent('dialog',{timeout:5000}).then(async prompt=>{await prompt.dismiss();return {kind:prompt.type(),message:prompt.message()}}),
  page.evaluate(id=>window.aiOfficeTabs.close(id),file.id),
 ])
 assert.deepEqual(closePrompt,{kind:'alert',message:'An operation in “Ledger.CSV” is in progress or awaiting confirmation. Check its status before closing.'})
 await expect(tab).toHaveAttribute('aria-selected','true')
 await confirmCopy.click()
 await expect(frame.getByText('Could not confirm the copy. Check My files.',{exact:true})).toBeVisible()
 await page.route('**/files/'+published.fileId+'/revisions/'+published.revision,route=>route.fulfill({json:{...published,sha256:'0'.repeat(64)}}),{times:1})
 await confirmCopy.click()
 await expect(frame.getByText('Could not confirm the copy. Check My files.',{exact:true})).toBeVisible()
 await confirmCopy.click()
 await expect(frame.getByText('Saved copy: Ledger values.csv',{exact:true})).toBeVisible({timeout:30000})
 assert.equal(finishes.length,3)
 assert.equal(new Set(finishes).size,1)
 await page.unroute('**/api/v1/uploads/*/finish')
 assert.equal((await f.files.listFiles(token)).files.length,2)
 const csvCopy=(await f.files.listFiles(token)).files.find(item=>item.name==='Ledger values.csv')
 assert.ok(csvCopy)
 assert.ok((await workspace.listFiles(token,{folderId:exports.id})).files.some(item=>item.id===csvCopy.id))
 assert.equal(csvCopy.format,'csv')
 assert.notEqual(csvCopy.id,file.id)
 assert.deepEqual(await f.files.readFile(token,csvCopy.id,csvCopy.revision),Buffer.from('\ufeffName,Code\r\nBeta,007\r\n'))
 assert.equal(await head(),file.revision)
 await expect(tab).toHaveAttribute('aria-selected','true')
 const save=async()=>{await tab.focus();await page.keyboard.press('ControlOrMeta+s')}
 const formatDialog=frame.locator('dialog.web-csv-export-dialog')
 await save()
 await expect(formatDialog).toContainText('Keep this file in CSV format?')
 await formatDialog.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal(await head(),file.revision)
 await save()
 await formatDialog.getByRole('button',{name:'Save as .xlsx',exact:true}).click()
 const copyDialog=frame.getByRole('dialog',{name:'Save a copy to your workspace'})
 await expect(copyDialog.getByLabel('File name')).toHaveValue('Ledger.xlsx')
 await expect(copyDialog.getByLabel('File format',{exact:true})).toHaveCount(0)
 await copyDialog.getByRole('button',{name:'Save copy',exact:true}).click()
 const copy=async()=> (await f.files.listFiles(token)).files.find(item=>item.name==='Ledger.xlsx')
 await expect(frame.getByText('Saved copy: Ledger.xlsx',{exact:true})).toBeVisible({timeout:30000})
 await expect.poll(async()=>Boolean(await copy()),{timeout:30000}).toBe(true)
 await expect(page.locator('.recent-row').getByText('Ledger.xlsx',{exact:true})).toBeAttached()
 const xlsx=await copy()
 const zip=await JSZip.loadAsync(await f.files.readFile(token,xlsx.id,xlsx.revision))
 assert.match(await zip.file('xl/worksheets/sheet1.xml').async('string'),/Beta/)
 assert.equal(await head(),file.revision)
 await save()
 await formatDialog.getByRole('button',{name:'Continue as CSV',exact:true}).click()
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 assert.deepEqual(await f.files.readFile(token,file.id,file.revision),original)
 assert.deepEqual(await f.files.readFile(token,file.id,await head()),Buffer.from('\ufeffName,Code\r\nBeta,007\r\n'))
 await page.reload()
 await expect(workbook).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect.poll(values).toEqual(['Name','Beta','007'])
 const renamedTab=await renameSpreadsheetTab(page,tab,'Revised ledger','CSV')
 await checkSavedTabDownload(page,renamedTab,'Revised ledger.CSV',await f.files.readFile(token,file.id,await head()))
 await renamedTab.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await expect(csvCopyDialog.getByLabel('File name')).toHaveValue('Revised ledger.xlsx')
 await csvCopyDialog.getByRole('button',{name:'Cancel',exact:true}).click()

 await page.getByRole('tab',{name:'首页',exact:true}).click()
 await page.getByRole('button',{name:/^(打开本地文件|Open local files?)/i}).click()
 await picker.setInputFiles({name:'Blank.csv',mimeType:'text/csv',buffer:Buffer.alloc(0)})
 await upload.getByRole('button',{name:'开始上传（1）',exact:true}).click()
 await expect(upload).toContainText('已完成 1',{timeout:60000})
 await upload.getByRole('button',{name:'完成',exact:true}).click()
 const blank=(await f.files.listFiles(token)).files.find(item=>item.name==='Blank.csv')
 assert.equal(blank.size,0)
 const blankFrame=page.frameLocator(`iframe[data-document-id="${blank.id}"]`)
 const emptyWorkbook=blankFrame.locator('html')
 await expect(emptyWorkbook).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(blankFrame.locator('.csv-empty-notice')).toBeVisible()
 await emptyWorkbook.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A1').setValue('First row'))
 await page.getByRole('tab',{name:'Blank.csv',exact:true}).focus()
 await page.keyboard.press('ControlOrMeta+s')
 await blankFrame.getByRole('button',{name:'Continue as CSV',exact:true}).click()
 const blankHead=async()=>(await f.files.openFile(token,blank.id)).file.revision
 await expect.poll(blankHead,{timeout:30000}).not.toBe(blank.revision)
 assert.deepEqual(await f.files.readFile(token,blank.id,blank.revision),Buffer.alloc(0))
 assert.deepEqual(await f.files.readFile(token,blank.id,await blankHead()),Buffer.from('\ufeffFirst row\r\n'))

 const sourceRevision=await blankHead()
 const generatedText='Label,Code\r\n"West, coast",007\r\n'
 const generated=await emptyWorkbook.evaluate((_node,content)=>window.desktopApi.createDocument({
  type:'csv',title:'Revised ledger',content,
 }),generatedText)
 assert.deepEqual(generated,{ok:true,name:'Revised ledger-2.csv'})
 assert.equal(await blankHead(),sourceRevision)
 await expect(page.getByRole('tab',{name:generated.name,exact:true})).toHaveAttribute('aria-selected','true')
 const generatedFile=(await f.files.listFiles(token)).files.find(item=>item.name===generated.name)
 assert.equal(generatedFile.format,'csv')
 assert.deepEqual(await f.files.readFile(token,generatedFile.id,generatedFile.revision),Buffer.from('\ufeff'+generatedText))
 const generatedWorkbook=page.frameLocator(`iframe[data-document-id="${generatedFile.id}"]`).locator('html')
 await expect(generatedWorkbook).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect.poll(()=>generatedWorkbook.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return sheet&&['A2','B2'].map(cell=>sheet.getRange(cell).getValue())
 })).toEqual(['West, coast','007'])
})

test('workspace opens XLSM, writes cell edits and saves XLSM copies with the original VBA part',{skip:!built,timeout:180000},async t=>{
 const {macroWorkbook,vbaFixture}=await import('../helpers/xlsm.mjs')
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+12
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...sheets})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.getByRole('button',{name:/^(打开本地文件|Open local files?)/i}).click()
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 const picker=upload.locator('input[type=file]')
 await expect(picker).toHaveAttribute('accept',/(?:^|,)\.xlsm(?:,|$)/)
 const original=await macroWorkbook(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 await picker.setInputFiles({name:'Ledger.XLSM',mimeType:'application/vnd.ms-excel.sheet.macroEnabled.12',buffer:original})
 await upload.getByRole('button',{name:'开始上传（1）',exact:true}).click()
 await expect(upload).toContainText('已完成 1',{timeout:60000})
 await upload.getByRole('button',{name:'完成',exact:true}).click()
 const token=f.alice.token,[file]=(await f.files.listFiles(token)).files
 assert.equal(file.format,'xlsm')
 const editor=page.frameLocator(`iframe[data-document-id="${file.id}"]`),html=editor.locator('html')
 const tab=page.getByRole('tab',{name:'Ledger.XLSM',exact:true})
 await expect(html).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(58))
 const head=async()=>(await f.files.openFile(token,file.id)).file.revision
 await tab.focus()
 await page.keyboard.press('ControlOrMeta+s')
 await expect(editor.locator('.app-toast')).toHaveText('Saved.',{timeout:30000})
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 async function verify(id,revision){
  const zip=await JSZip.loadAsync(await f.files.readFile(token,id,revision))
  assert.deepEqual(await zip.file('xl/vbaProject.bin').async('nodebuffer'),vbaFixture)
  assert.match(await zip.file('[Content_Types].xml').async('string'),/sheet\.macroEnabled\.main\+xml/)
  assert.match(await zip.file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*r="A2"[^>]*>\s*<v>58<\/v>/)
 }
 await checkSavedTabDownload(page,tab,file.name,await f.files.readFile(token,file.id,await head()))
 await verify(file.id,await head())
 assert.deepEqual(await f.files.readFile(token,file.id,file.revision),original)
 const renamedTab=await renameSpreadsheetTab(page,tab,'Macro ledger','XLSM')
 await checkSavedTabDownload(page,renamedTab,'Macro ledger.XLSM',await f.files.readFile(token,file.id,await head()))
 const workspace=createWorkspaceService(f.transactions)
 const parent=await workspace.createFolder(token,{name:'Reports',parentId:null})
 const folder=await workspace.createFolder(token,{name:'Macros',parentId:parent.id})
 await workspace.moveFile(token,file.id,{folderId:folder.id})
 await renamedTab.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const dialog=editor.getByRole('dialog',{name:'Save a copy to your workspace'})
 await expect(dialog.getByLabel('File name')).toHaveValue('Macro ledger.xlsm')
 const location=dialog.getByRole('combobox',{name:'Folder',exact:true})
 await expect(location.getByRole('option',{name:'Reports / Macros',exact:true})).toHaveCount(1)
 await expect(location).toHaveValue(folder.id)
 await dialog.getByLabel('File name').fill('Ledger copy.xlsm')
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(editor.getByText('Saved copy: Ledger copy.xlsm',{exact:true})).toBeVisible({timeout:30000})
 const copy=(await f.files.listFiles(token)).files.find(item=>item.name==='Ledger copy.xlsm')
 assert.ok(copy)
 assert.ok((await workspace.listFiles(token,{folderId:folder.id})).files.some(item=>item.id===copy.id))
 assert.equal(copy.format,'xlsm')
 await verify(copy.id,copy.revision)
})

for(const showFormulas of [false,true])test(`read-only workbook preview retains sparse cell coordinates after a download retry (formula view ${showFormulas})`,{skip:!built,timeout:45000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+24
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,localShellDirectory:officeBrowserAsset('local-shell')})
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 const sheet='xl/worksheets/sheet1.xml'
 const rich='<is><r><t>北京</t></r><r><t xml:space="preserve"> 市</t></r><rPh sb="0" eb="2"><t>běijīng</t></rPh></is>'
 const hiddenSheet='xl/worksheets/sheet2.xml'
 zip.file('xl/workbook.xml',(await zip.file('xl/workbook.xml').async('string')).replace('</sheets>','<sheet name="Internal ledger" sheetId="2" state="veryHidden" r:id="rId3"/></sheets>'))
 zip.file('xl/_rels/workbook.xml.rels',(await zip.file('xl/_rels/workbook.xml.rels').async('string')).replace('</Relationships>','<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'))
 zip.file('[Content_Types].xml',(await zip.file('[Content_Types].xml').async('string')).replace('</Types>','<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'))
 zip.file(hiddenSheet,'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="str"><v>Internal ledger total</v></c></row></sheetData></worksheet>')
 const rowXml='<row r="99" hidden="1"><c t="str"><v>Hidden detail</v></c></row><row r="100"><c r="G100" t="str"><v>Hidden column value</v></c><c r="AA100"><v>27</v></c><c r="AB100" t="inlineStr">'+rich+'</c><c r="AC100" t="b"><v>1</v></c></row>'
 zip.file(sheet,(await zip.file(sheet).async('string')).replace('<sheetView workbookViewId="0"','<sheetView workbookViewId="0" rightToLeft="1" view="pageLayout" zoomScale="75" zoomScaleNormal="130" showGridLines="0" showFormulas="'+Number(showFormulas)+'"').replace('</cols>','<col min="7" max="26" hidden="true"/><col min="27" max="27" width="36" customWidth="1"/></cols>').replace('</sheetData>',rowXml+'</sheetData><mergeCells count="1"><mergeCell ref="AC100:AE102"/></mergeCells>'))
 const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 zip.file('xl/workbook.xml',(await zip.file('xl/workbook.xml').async('string')).replace('<sheets>','<sheets><sheet name="Revenue chart" sheetId="3" r:id="chartTab"/>'))
 zip.file('xl/_rels/workbook.xml.rels',(await zip.file('xl/_rels/workbook.xml.rels').async('string')).replace('</Relationships>',`<Relationship Id="chartTab" Type="${rel}/chartsheet" Target="chartsheets/sheet3.xml"/></Relationships>`))
 zip.file('[Content_Types].xml',(await zip.file('[Content_Types].xml').async('string')).replace('</Types>','<Override PartName="/xl/chartsheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/></Types>'))
 zip.file('xl/chartsheets/sheet3.xml',`<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><drawing r:id="rId1"/></chartsheet>`)
 const chartPath='xl/charts/chart1.xml'
 const categories='<c:cat><c:multiLvlStrRef><c:f>Acceptance!$E$2:$F$3</c:f><c:multiLvlStrCache><c:ptCount val="2"/><c:lvl><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:lvl><c:lvl><c:pt idx="0"><c:v>2026</c:v></c:pt></c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>'
 zip.file(chartPath,(await zip.file(chartPath).async('string')).replace('<c:val>',categories+'<c:val>').replace('<c:formatCode>General</c:formatCode>','<c:formatCode>$0.00</c:formatCode>'))
 zip.file('xl/chartsheets/_rels/sheet3.xml.rels',await zip.file('xl/worksheets/_rels/sheet1.xml.rels').async('string'))
 const bytes=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Sparse workbook.xlsx')
 await f.app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const content='/api/v1/files/'+file.fileId+'/content?revision='+file.revision
 await page.route(origin+content,route=>route.fulfill({status:503}),{times:1})
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 await page.getByRole('button',{name:'重新加载预览'}).click()
 const tables=page.locator('.document-preview-main table')
 await expect(tables).toHaveCount(2)
 const chart=tables.first()
 await expect(chart.getByRole('columnheader')).toHaveText(['系列','类别','值'])
 await expect(chart.getByRole('row').nth(1).getByRole('cell')).toHaveText(['Revenue','2026 / Q1','$12.50'])
 await expect(chart.getByRole('row').nth(2).getByRole('cell')).toHaveText(['Revenue','2026 / Q2','$7.50'])
 const grid=tables.nth(1)
 await expect(grid).toHaveCSS('direction','rtl')
 const widthRatio=await grid.evaluate(table=>table.getBoundingClientRect().width/table.offsetWidth)
 assert.ok(Math.abs(widthRatio-1.3)<0.01,'normal-view table width at 130%: '+widthRatio)
 const a=await grid.getByRole('columnheader',{name:'A',exact:true}).boundingBox()
 const aa=await grid.getByRole('columnheader',{name:'AA',exact:true}).boundingBox()
 assert.ok(a&&aa&&a.x>aa.x)
 assert.ok(Math.abs(aa.width/a.width-2)<0.02,'AA should be twice as wide as A')
 await expect(grid.getByRole('rowheader',{name:'99',exact:true})).toHaveCount(0)
 await expect(page.locator('.document-preview-main')).not.toContainText(/Internal ledger|Hidden detail|Hidden column value/)
 const data=grid.getByRole('row').filter({has:page.getByRole('rowheader',{name:'2',exact:true})})
 await expect(data.getByRole('cell').nth(1)).toHaveText(showFormulas?'=A2*2':'999')
 await expect(data.getByRole('cell').nth(2)).toHaveText('1/1/2024')
 await expect(data.getByRole('cell').nth(3)).toHaveText('12.50%')
 await expect(data.getByRole('cell').nth(4)).toHaveText('1234.57 kg')
 await expect(grid.getByRole('columnheader').nth(6)).toHaveText('AA')
 const row=grid.getByRole('row').filter({has:page.getByRole('rowheader',{name:'100',exact:true})})
 await expect(row.getByRole('cell').nth(6)).toHaveCSS('border-top-style','none')
 await expect(row.getByRole('cell').nth(6)).toHaveText('27')
 await expect(row.getByRole('cell').nth(7)).toHaveText('北京 市')
 await expect(row.getByRole('cell').nth(8)).toHaveText('TRUE')
 await expect(row.getByRole('cell').nth(8)).toHaveCSS('direction','ltr')
 await expect(row.getByRole('cell').nth(8)).toHaveAttribute('colspan','3')
 await expect(row.getByRole('cell').nth(8)).toHaveAttribute('rowspan','3')
 await expect(grid.getByRole('rowheader').last()).toHaveText('102')
 await expect(grid.getByRole('columnheader').last()).toHaveText('AE')
 await expect(page.locator('.document-preview-main a[download]')).toHaveAttribute('href',content)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('read-only presentation preview keeps formatted runs and line breaks in their paragraph',{skip:!built,timeout:45000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+35
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,localShellDirectory:officeBrowserAsset('local-shell')})
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const slide='ppt/slides/slide1.xml'
 const title='<a:t>Acceptance title</a:t></a:r>'
 const xml=await zip.file(slide).async('string')
 assert.ok(xml.includes(title))
 zip.file(slide,xml.replace(title,title+'<a:r><a:rPr b="1"/><a:t> Q4</a:t></a:r><a:br/><a:r><a:t>Forecast</a:t></a:r>'))
 const bytes=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Forecast.pptx')
 await f.app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const content='/api/v1/files/'+file.fileId+'/content?revision='+file.revision
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 const cell=page.locator('.document-preview-main table').first().getByRole('cell').first()
 await expect(cell).toBeVisible()
 assert.equal(await cell.textContent(),'Acceptance title Q4\nForecast')
 await expect(page.locator('.document-preview-main a[download]')).toHaveAttribute('href',content)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('read-only Word preview shows the current revision text and table without the native editor',{skip:!built,timeout:45000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+36
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,localShellDirectory:officeBrowserAsset('local-shell')})
 const zip=await JSZip.loadAsync(await docxBytes())
 const part='word/document.xml'
 const doc=await zip.file(part).async('string')
 assert.ok(doc.includes('<w:body>'))
 zip.file(part,doc.replace('<w:body>',`<w:body><w:p><w:del w:id="0" w:author="Editor"><w:r><w:delText>Previous estimate</w:delText></w:r></w:del>
  <w:r><w:rPr><w:strike/></w:rPr><w:t>Withdrawn offer</w:t></w:r></w:p><w:p><w:ins w:id="1" w:author="Editor"><w:r><w:t>Current forecast</w:t></w:r></w:ins></w:p>
  <w:p><w:pPr><w:bidi/><w:jc w:val="start"/></w:pPr><w:r><w:t>2026 إجمالي</w:t></w:r></w:p>
  <w:p><w:r><w:ruby><w:rubyPr><w:lid w:val="zh-CN"/></w:rubyPr><w:rt><w:r><w:t>yín háng</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>银行</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p>
  <w:p><w:r><w:t>H</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r><w:r><w:t>O · cm</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/><w:dstrike/></w:rPr><w:t>3</w:t></w:r></w:p><w:tbl><w:tblPr><w:bidiVisual/></w:tblPr><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/></w:tblGrid>
  <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Q4 total</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Budget</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>الفعلي</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`))
 const bytes=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Forecast.docx')
 await f.app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const content='/api/v1/files/'+file.fileId+'/content?revision='+file.revision
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 const article=page.getByRole('article',{name:'Word 正文'})
 await expect(article.getByText('Current forecast',{exact:true})).toBeVisible()
 await expect(article.getByText('Withdrawn offer',{exact:true})).toHaveCSS('text-decoration-line','line-through')
 await expect(article.locator('sup s')).toHaveCSS('text-decoration-style','double')
 const arabic=article.getByText('2026 إجمالي',{exact:true})
 await expect(arabic).toHaveCSS('direction','rtl')
 await expect(arabic).toHaveCSS('text-align','right')
 const ruby=article.locator('ruby')
 await expect(ruby).toHaveText('银行yín háng')
 await expect(ruby.locator('rt')).toHaveAttribute('lang','zh-CN')
 assert.ok(await ruby.evaluate(element=>{
  const base=document.createRange()
  base.selectNodeContents(element.firstChild)
  return element.querySelector('rt').getBoundingClientRect().top<base.getBoundingClientRect().top
 }))
 await expect(article.locator('sub')).toHaveText('2')
 await expect(article.locator('sup')).toHaveText('3')
 const lower=await article.locator('sub').boundingBox(),upper=await article.locator('sup').boundingBox()
 assert.ok(lower&&upper&&lower.y>upper.y)
 const total=article.getByRole('cell',{name:'Q4 total'})
 await expect(total).toHaveAttribute('rowspan','2')
 await expect(total).toHaveAttribute('colspan','2')
 const budget=await article.getByRole('cell',{name:'Budget',exact:true}).boundingBox()
 const actualCell=article.getByRole('cell',{name:'الفعلي',exact:true})
 await expect(actualCell.locator('p')).toHaveCSS('direction','rtl')
 await expect(article.getByText('Budget',{exact:true})).toHaveCSS('direction','ltr')
 const actual=await actualCell.boundingBox()
 const totalBox=await total.boundingBox()
 assert.ok(totalBox&&budget&&actual&&totalBox.x>budget.x&&budget.x===actual.x&&budget.y<actual.y)
 await expect(article).not.toContainText('Previous estimate')
 await expect(page.locator('.document-preview-main a[download]')).toHaveAttribute('href',content)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('Home downloads the original PDF when its native editor is unavailable',{skip:!built,timeout:45000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+37
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,localShellDirectory:officeBrowserAsset('local-shell')})
 const pdf=await PDFDocument.create()
 pdf.addPage().drawText('Archived report')
 const bytes=Buffer.from(await pdf.save())
 const {file}=await importFile(f,f.alice.token,bytes,'Archived report.pdf')
 await f.app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const content='/api/v1/files/'+file.fileId+'/content?revision='+file.revision
 await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 await expect(page.getByRole('alert')).toContainText('文件菜单中选择“下载原件”')
 await page.getByRole('alert').getByRole('button',{name:'关闭'}).click()
 await page.getByRole('treeitem',{name:/My files|个人文件/i}).first().click()
 const row=page.locator('.recent-row').filter({has:page.getByText('Archived report.pdf',{exact:true})})
 await row.locator('.more-btn').click()
 const [download,response]=await Promise.all([
  page.waitForEvent('download'),
  page.waitForResponse(r=>r.url()===origin+content+'&download=1'),
  page.getByRole('menuitem',{name:/下载原件|Download original/}).click(),
 ])
 assert.ok(response.ok())
 assert.equal(download.suggestedFilename(),'Archived report.pdf')
 assert.deepEqual(await readFile(await download.path()),bytes)
 await expect(page.getByRole('tab',{name:'Archived report.pdf'})).toHaveCount(0)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('workspace accepts Ctrl+O as soon as Home mounts after sign-in',{skip:!built,timeout:30000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+14
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,localShellDirectory:officeBrowserAsset('local-shell')})
 await f.app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 // Dispatch when Home first enters the DOM, without waiting for another paint
 // or passive React effects as a Playwright visibility assertion can do.
 await page.evaluate(()=>{
  const observer=new MutationObserver(()=>{
   if(!document.querySelector('.home'))return
   observer.disconnect()
   document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{
    key:'o',ctrlKey:true,bubbles:true,cancelable:true,
   }))
  })
  observer.observe(document.getElementById('app'),{childList:true,subtree:true})
 })
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.getByRole('dialog',{name:'上传文件',exact:true})).toBeVisible()
})

test(`workspace opens TSV${workbookImportWasi?' and legacy workbooks':''} uploads as editable XLSX copies`,{skip:!built,timeout:workbookImportWasi?240000:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+9
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 const started=performance.now(),trace=[]
 const record=(phase,detail)=>{if(trace.length<120)trace.push({ms:Math.round(performance.now()-started),phase,...detail})}
 let completed=false
 t.after(()=>{if(!completed&&trace.length)t.diagnostic('Workbook batch trace: '+JSON.stringify(trace))})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
  DYOFFICE_XLSX_WASI_REFRESH_RUNNER:workbookImportWasi,
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const convertXls=sheets.sheetsNative.convertLegacyXls
 if(convertXls)sheets.sheetsNative.convertLegacyXls=async(bytes,signal)=>{
  record('xls converter entered',{bytes:bytes.length})
  try {
   const output=await convertXls(bytes,signal)
   record('xls converter returned',{bytes:output.length})
   return output
  } catch(error) {
   const code=typeof error?.code==='string'&&/^[A-Z_]{1,40}$/.test(error.code)?error.code:undefined
   record('xls converter rejected',{code,status:error?.statusCode})
   throw error
  }
 }
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...sheets})
 f.cleanup.unshift(()=>app.close())
 let nextRequest=0
 app.server.prependListener('request',(request,response)=>{
  const path=request.url?.split('?')[0]
  if(!path?.startsWith('/api/v1/')||!/\/convert-(?:xls|tsv)$|\/(?:content|finish|sheets\/(?:inspect|range))$/.test(path))return
  const id=++nextRequest,route=path.replace(/\/[0-9a-f-]{36}(?=\/)/gi,'/:id')
  record('HTTP received',{id,method:request.method,route})
  response.once('finish',()=>record('HTTP completed',{id,status:response.statusCode,retryAfter:response.getHeader('retry-after')}))
 })
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.keyboard.press('ControlOrMeta+o')
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 const picker=upload.locator('input[type=file]')
 await expect(picker).toHaveAttribute('accept',workbookImportWasi?/(?:^|,)\.xls(?:,|$)/:/(?:^|,)\.tsv$/)
 const legacySource=workbookImportWasi?await readFile(new URL('../../../sheets/native/xlsx-engine/tests/fixtures/cell-styles.xls',import.meta.url)):null
 await picker.setInputFiles([
  {name:'Quarter.TSV',mimeType:'text/tab-separated-values',buffer:Buffer.from('\ufeffName\tAmount\r\nA, B, C, D, E\t42\r\n=1+2\t5')},
  {name:'Blank.tsv',mimeType:'text/tab-separated-values',buffer:Buffer.alloc(0)},
  ...(legacySource?[
   {name:'Styled.XLS',mimeType:'application/vnd.ms-excel',buffer:legacySource},
   {name:'Broken.xls',mimeType:'application/vnd.ms-excel',buffer:Buffer.from('not a workbook')},
  ]:[]),
 ])
 await upload.getByRole('button',{name:`开始上传（${legacySource?4:2}）`,exact:true}).click()
 await expect(upload).toContainText(`已完成 ${legacySource?3:2}`,{timeout:60000})
 if(legacySource)await expect(upload).toContainText('未完成 1')
 await upload.getByRole('button',{name:'完成',exact:true}).click()
 const {files}=await f.files.listFiles(f.alice.token)
 assert.deepEqual(files.map(file=>file.name).sort(),['Blank.xlsx','Quarter.xlsx',...(legacySource?['Styled.xlsx']:[])])
 const [quarter,blank]=['Quarter.xlsx','Blank.xlsx'].map(name=>files.find(file=>file.name===name))
 const frame=file=>page.frameLocator(`iframe[data-document-id="${file.id}"]`)
 try {
  await expect(frame(blank).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 } catch(error) {
  record('blank editor',{state:await frame(blank).locator('html').getAttribute('data-document-loading',{timeout:1000}).catch(()=>null)})
  throw error
 }
 const tab=page.getByRole('tab',{name:'Quarter.xlsx',exact:true})
 await tab.click()
 const workbook=frame(quarter).locator('html')
 await expect(workbook).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const values=()=>workbook.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return sheet&&['A1','A2','B2','A3'].map(cell=>sheet.getRange(cell).getValue())
 })
 await expect.poll(values).toEqual(['Name','A, B, C, D, E',42,'=1+2'])
 await workbook.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B2').setValue(51))
 const head=async()=>(await f.files.openFile(f.alice.token,quarter.id)).file.revision
 const base=await head()
 await tab.focus()
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(head,{timeout:30000}).not.toBe(base)
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,quarter.id,await head()))
 const sheet=await zip.file('xl/worksheets/sheet1.xml').async('string')
 assert.match(sheet,/<c\b[^>]*\br="B2"[^>]*>\s*<v>51<\/v>/)
 if(legacySource){
  const legacy=files.find(file=>file.name==='Styled.xlsx')
  const legacyTab=page.getByRole('tab',{name:legacy.name,exact:true})
  await legacyTab.click()
  const html=frame(legacy).locator('html')
  await expect(html).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  const savedWorkbook=await JSZip.loadAsync(await f.files.readFile(f.alice.token,legacy.id,legacy.revision))
  const styles=await savedWorkbook.file('xl/styles.xml').async('string')
  assert.match(styles,/<fgColor rgb="FF003366"\/>/)
  assert.match(styles,/<alignment[^>]*textRotation="45"/)
  const image=await savedWorkbook.file('xl/media/image1.png').async('nodebuffer')
  assert.equal(image.subarray(1,4).toString(),'PNG')
  await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A20').setValue(73))
  const legacyHead=async()=>(await f.files.openFile(f.alice.token,legacy.id)).file.revision
  await legacyTab.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(legacyHead,{timeout:30000}).not.toBe(legacy.revision)
  const edited=await JSZip.loadAsync(await f.files.readFile(f.alice.token,legacy.id,await legacyHead()))
  assert.match(await edited.file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*\br="A20"[^>]*>\s*<v>73<\/v>/)
  assert.deepEqual(await edited.file('xl/media/image1.png').async('nodebuffer'),image)
  await legacyTab.focus()
  await page.keyboard.press('ControlOrMeta+o')
  await expect(picker).toHaveAttribute('accept',/(?:^|,)\.ods,\.ots(?:,|$)/)
  const odf=await readFile(new URL('../../../sheets/native/xlsx-engine/tests/fixtures/cross-sheet-references.ods',import.meta.url))
  const template=await JSZip.loadAsync(odf)
  template.file('mimetype','application/vnd.oasis.opendocument.spreadsheet-template')
  await picker.setInputFiles([
   {name:'Skip.ods',mimeType:'application/vnd.oasis.opendocument.spreadsheet',buffer:odf},
   {name:'References.ods',mimeType:'application/vnd.oasis.opendocument.spreadsheet',buffer:odf},
   {name:'Template.ots',mimeType:'application/vnd.oasis.opendocument.spreadsheet-template',buffer:await template.generateAsync({type:'nodebuffer'})},
  ])
  await upload.getByRole('button',{name:'开始上传（3）',exact:true}).click()
  const prompt=upload.getByRole('group',{name:'OpenDocument 转换'})
  await expect(prompt).toContainText('Skip.ods')
  await prompt.getByRole('button',{name:'跳过此文件'}).click()
  await expect(prompt).toContainText('References.ods')
  await prompt.getByRole('checkbox',{name:'下次直接转换'}).check()
  await prompt.getByRole('button',{name:'转换并打开'}).click()
  await expect(upload).toContainText('已完成 2 · 已跳过 1',{timeout:60000})
  await upload.getByRole('button',{name:'完成',exact:true}).click()
  assert.equal((await f.preferences.get(f.alice.token)).skipOdsImportPrompt,true)
  assert.equal((await f.preferences.get(f.alice.token)).skipOdtImportPrompt,false)
  const postImport=(await f.files.listFiles(f.alice.token)).files
  assert.equal(postImport.some(file=>file.name==='Skip.xlsx'),false)
  for(const name of ['References.xlsx','Template.xlsx']){
   const file=postImport.find(file=>file.name===name)
   assert.ok(file)
   const converted=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.id,file.revision))
   const xml=await converted.file('xl/worksheets/sheet1.xml').async('string')
   assert.match(xml,/<f>Other!A1\*2<\/f><v>200<\/v>/)
  }
  const references=postImport.find(file=>file.name==='References.xlsx')
  const referencesTab=page.getByRole('tab',{name:references.name,exact:true})
  await referencesTab.click()
  const referencesHtml=frame(references).locator('html')
  await expect(referencesHtml).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  await referencesHtml.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A20').setValue(52))
  await referencesTab.focus()
  await page.keyboard.press('ControlOrMeta+s')
  const referenceHead=async()=>(await f.files.openFile(f.alice.token,references.id)).file.revision
  await expect.poll(referenceHead,{timeout:30000}).not.toBe(references.revision)
  const savedOdf=await JSZip.loadAsync(await f.files.readFile(f.alice.token,references.id,await referenceHead()))
  const savedSheet=await savedOdf.file('xl/worksheets/sheet1.xml').async('string')
  assert.match(savedSheet,/<c\b[^>]*\br="A20"[^>]*>\s*<v>52<\/v>/)
  assert.match(savedSheet,/<f>Other!A1\*2<\/f>/)
  await page.reload()
  await expect.poll(()=>referencesHtml.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A20').getValue()),{timeout:30000}).toBe(52)
  await tab.click()
 }
 await page.reload()
 await expect.poll(values,{timeout:30000}).toEqual(['Name','A, B, C, D, E',51,'=1+2'])
 completed=true
})

for(const family of ['OpenDocument','legacy Office','Hancom'])test(`workspace converts ${family} files into editable copies`,{skip:!built,timeout:180000},async t=>{
 const legacy=family==='legacy Office',hancom=family==='Hancom'
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+13
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',showAssistant:false,skipOdfImportPrompt:legacy})
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),
  nativeDocsDirectory:officeBrowserAsset('docs'),nativeSlidesDirectory:officeBrowserAsset('slides'),
  slidesHost:{openSession:input=>openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})},
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const workspaceFiles=async()=>(await f.files.listFiles(f.alice.token)).files
 const korean='한글 업무 보고서'
 const docs=hancom?[
  ['Report','hwp','docx','hwp',korean,'word/document.xml'],
  ['Memo','hwpx','docx','hwpx',korean,'word/document.xml'],
  ['Zip from portal','hwp','docx','hwpx',korean,'word/document.xml'],
  ['Binary from portal','hwpx','docx','hwp',korean,'word/document.xml'],
 ]:legacy?[
  ['Memo','doc','docx','word','Legacy DOC text extraction','word/document.xml'],
  ['Template','dot','docx','word','Legacy DOC text extraction','word/document.xml'],
  ['Briefing','ppt','pptx','slides','Legacy PPT title','ppt/slides/slide1.xml'],
 ]:[
  ['Memo','odt','docx','text','Memo heading','word/document.xml'],
  ['Template','ott','docx','text','Template heading','word/document.xml'],
  ['Briefing','odp','pptx','presentation','Briefing title','ppt/slides/slide1.xml'],
  ['Theme','otp','pptx','presentation','Theme title','ppt/slides/slide1.xml'],
 ]
 const sources=[]
 let hancomInputs
 if(hancom){
  const {HwpDocument,initSync}=await import('@rhwp/core')
  const require=createRequire(import.meta.url)
  initSync({module:await readFile(require.resolve('@rhwp/core/rhwp_bg.wasm'))})
  const document=HwpDocument.createEmpty()
  try {
   document.createBlankDocument()
   document.insertText(0,0,0,korean)
   hancomInputs={hwp:Buffer.from(document.exportHwp()),hwpx:Buffer.from(document.exportHwpx()),encrypted:Buffer.from(document.exportHwpWithPassword('fixture-password'))}
  } finally {document.free()}
 }
 for(const [name,ext,,kind,content] of docs){
  if(hancom){
   sources.push({name:`${name}.${ext}`,mimeType:'application/octet-stream',buffer:hancomInputs[kind]})
   continue
  }
  if(legacy){
   const fixture=kind==='word'?'doc2docx/tests/fixtures/text-basic.doc':'file-parse/tests/fixtures/legacy-sample.ppt'
   let buffer=await readFile(new URL(`../../../../packages/${fixture}`,import.meta.url))
   if(ext==='dot'){
    const template=CFB.read(buffer,{type:'buffer'}),word=CFB.find(template,'/WordDocument')
    word.content.writeUInt16LE(word.content.readUInt16LE(10)|1,10)
    buffer=CFB.write(template,{type:'buffer'})
   }
   sources.push({name:`${name}.${ext}`,mimeType:'application/octet-stream',buffer})
   continue
  }
  const zip=new JSZip()
  zip.file('mimetype',`application/vnd.oasis.opendocument.${kind}${ext==='ott'||ext==='otp'?'-template':''}`)
  const body=kind==='text'?`<text:h text:outline-level="1">${content}</text:h>`:
   `<draw:page draw:name="1"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="10cm" svg:height="2cm"><draw:text-box><text:p>${content}</text:p></draw:text-box></draw:frame></draw:page>`
  zip.file('content.xml',`<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:body><office:${kind}>${body}</office:${kind}></office:body></office:document-content>`)
  sources.push({name:`${name}.${ext}`,mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})})
 }
 const token=f.alice.token,csrf=createCsrfService({db:f.db,deploymentId:f.deploymentId,origin,key:f.csrfKey})
 const workspace=createWorkspaceService(f.transactions)
 const parent=hancom?await workspace.createFolder(token,{name:'Reports',parentId:null}):null
 const destination=parent?await workspace.createFolder(token,{name:'Converted',parentId:parent.id}):null
 const convert=(buffer,headers={})=>app.inject({method:'POST',url:`/api/v1/files/convert-${docs[0][1]}`,payload:buffer,
  headers:{origin,'content-type':'application/octet-stream',...headers}})
 assert.equal((await convert(sources[0].buffer)).statusCode,401)
 const auth={cookie:`${SESSION_COOKIE}=${token}`,'x-csrf-token':csrf.sessionToken(token)}
 assert.equal((await convert(hancom?hancomInputs.encrypted:sources[2].buffer,auth)).statusCode,400)
 const malformed=hancom?await JSZip.loadAsync(hancomInputs.hwpx):new JSZip()
 malformed.file(hancom?'Contents/section0.xml':'content.xml','<!DOCTYPE doc [<!ENTITY value "test">]><doc>&value;</doc>')
 assert.equal((await convert(await malformed.generateAsync({type:'nodebuffer'}),auth)).statusCode,400)
 // Selecting a file for conversion must not publish or store its source bytes.
 await page.getByRole('button',{name:/^(打开本地文件|Open local files?)/i}).click()
 const dialog=page.getByRole('dialog',{name:'上传文件',exact:true}),picker=dialog.locator('input[type=file]')
 const accept=(await picker.getAttribute('accept')).split(',')
 for(const [,ext] of docs)assert.ok(accept.includes('.'+ext))
 await picker.setInputFiles(sources)
 if(destination){
  const row=dialog.getByRole('listitem').filter({hasText:'Report.hwp'})
  await row.getByText('保存转换副本', {exact:true}).click()
  await row.getByLabel('副本名称', {exact:true}).fill('Filed report')
  await row.getByLabel('保存位置', {exact:true}).selectOption({label:'Reports / Converted'})
 }
 await dialog.getByRole('button',{name:`开始上传（${docs.length}）`,exact:true}).click()
 const prompt=dialog.getByRole('group',{name:hancom?'Hancom 转换':legacy?'旧版 Office 转换':'OpenDocument 转换',exact:true})
 for(const [index,[name,ext,format]] of docs.entries()){
  await expect(prompt).toContainText(`${name}.${ext}`,{timeout:30000})
  await expect(prompt).toContainText(format.toUpperCase()+' 副本')
  if(index===0)assert.deepEqual(await workspaceFiles(),[])
  if(hancom)await prompt.getByRole('checkbox',{name:'下次直接转换'}).check()
  await prompt.getByRole('button',{name:'转换并打开',exact:true}).click()
  if(hancom)break
 }
 await expect(dialog).toContainText(`已完成 ${docs.length}`,{timeout:60000})
 await dialog.getByRole('button',{name:'完成',exact:true}).click()
 const stored=await workspaceFiles()
 const savedName=(name,format)=>`${hancom&&name==='Report'?'Filed report':name}.${format}`
 assert.deepEqual(stored.map(item=>item.name).sort(),docs.map(([name,,format])=>savedName(name,format)).sort())
 if(destination)assert.deepEqual((await workspace.listFiles(token,{folderId:destination.id})).files.map(file=>file.name),['Filed report.docx'])
 for(const [name,,format,,content,part] of docs){
  const file=stored.find(item=>item.name===savedName(name,format))
  assert.equal(file.format,format)
  await page.getByRole('tab',{name:file.name,exact:true}).click()
  const native=page.frameLocator(`iframe[data-document-id="${file.id}"]`)
  await expect(native.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.id,file.revision))
  assert.ok((await zip.file(part).async('string')).includes(content),file.name)
 }
 if(hancom){
  const saved=await f.preferences.get(token)
  assert.equal(saved.skipHwpImportPrompt,true)
  assert.equal(saved.skipOdtImportPrompt,false)
  const uploadAgain=async name=>{
   await page.getByRole('tab',{name:'首页',exact:true}).click()
   await page.getByRole('button',{name:/^(打开本地文件|Open local files?)/i}).click()
   await picker.setInputFiles({...sources[1],name})
   await dialog.getByRole('button',{name:'开始上传（1）',exact:true}).click()
  }
  await page.reload()
  await uploadAgain('Remembered.hwpx')
  await expect(dialog).toContainText('已完成 1',{timeout:30000})
  await dialog.getByRole('button',{name:'完成',exact:true}).click()
  await page.getByRole('tab',{name:'首页',exact:true}).click()
  await accountAction(page,'个人设置')
  const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
  await settingsTab(settings,'通用偏好')
  const confirm=settings.getByRole('switch',{name:'确认文件格式转换',exact:true})
  await expect(confirm).not.toBeChecked()
  await confirm.check()
  await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
  await expect(settings).toContainText('个人偏好已保存')
  await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
  assert.equal((await f.preferences.get(token)).skipHwpImportPrompt,false)
  await uploadAgain('Ask again.hwpx')
  await expect(prompt).toContainText('Ask again.hwpx')
  await prompt.getByRole('button',{name:'跳过此文件',exact:true}).click()
  await expect(dialog).toContainText('已跳过 1')
  assert.equal((await workspaceFiles()).some(file=>file.name==='Ask again.docx'),false)
 }
})

test('workspace interface theme updates four open editors and document theme updates the Word and Excel canvases',{skip:!built,timeout:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+6
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',theme:'dark',documentTheme:'light',showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),nativeDocsDirectory:officeBrowserAsset('docs'),
  nativeSheetsDirectory:officeBrowserAsset('sheets'),...sheets,nativePdfDirectory:officeBrowserAsset('pdf'),nativeSlidesDirectory:officeBrowserAsset('slides'),
  slidesHost:{openSession(input){return openIsolatedPptxSession({fileId:input.fileId,revision:input.revision,bytes:input.bytes},{timeoutMs:60000,unsafeTestOnly:true})}},
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const pdf=await PDFDocument.create();pdf.addPage([320,240]).drawText('Theme check')
 const originals=[await docxBytes(),await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)),await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)),Buffer.from(await pdf.save())]
 const files=[]
 for(const [index,name] of ['theme.docx','theme.xlsx','theme.pptx','theme.pdf'].entries())files.push((await importFile(f,f.alice.token,originals[index],name)).file)
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext({colorScheme:'light'})
 const page=await context.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 for(const [index,file] of files.entries()){
  await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
  await expect(frame(file.fileId).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  if(index<2)await expect(frame(file.fileId).locator('html')).toHaveAttribute('data-doc-theme','light')
  await expect(frame(file.fileId).locator('html')).toHaveAttribute('data-theme','dark')
 }
 const word=frame(files[0].fileId).locator('.workspace').first(),excel=frame(files[1].fileId).locator('html')
 await expect(word).not.toHaveClass(/page-dark/)
 await expect(excel).not.toHaveClass(/univer-dark/)
 async function setTheme(documentTheme,interfaceLabel){
  await page.getByRole('tab',{name:'首页',exact:true}).click()
  await accountAction(page,'个人设置')
  const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
  await settingsTab(settings,'通用偏好')
  if(interfaceLabel){
   const option=settings.getByRole('radio',{name:interfaceLabel,exact:true})
   await option.press('Space')
   await expect(option).toBeChecked()
  }
  await settings.getByLabel('文档主题',{exact:true}).selectOption(documentTheme)
  await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
  await expect(settings).toContainText('个人偏好已保存')
  await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
 }
 const standaloneFile=(await importFile(f,f.alice.token,originals[3],'standalone-theme.pdf')).file
 const standalone=await context.newPage()
 await standalone.goto(origin+'/native-pdf/?fileId='+standaloneFile.fileId)
 const standaloneRoot=standalone.locator('html')
 await expect(standaloneRoot).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(standaloneRoot).toHaveAttribute('data-theme','dark')
 await standalone.evaluate(()=>window.pdfApi.onThemeChanged(theme=>{document.documentElement.dataset.observedTheme=theme}))
 await setTheme('dark','浅色')
 await expect(standaloneRoot).toHaveAttribute('data-observed-theme','light')
 await expect(page.locator('html')).toHaveAttribute('data-theme','light')
 for(const file of files)await expect(frame(file.fileId).locator('html')).toHaveAttribute('data-theme','light')
 assert.equal(await frame(files[2].fileId).locator('html').evaluate(()=>window.slidesApi.getTheme()),'light')
 assert.equal(await frame(files[3].fileId).locator('html').evaluate(()=>window.pdfApi.getTheme()),'light')
 await expect(word).toHaveClass(/page-dark/)
 await expect(excel).toHaveClass(/univer-dark/)
 await setTheme('follow','跟随系统')
 await expect(standaloneRoot).toHaveAttribute('data-observed-theme','system')
 await expect(word).not.toHaveClass(/page-dark/)
 await expect(excel).not.toHaveClass(/univer-dark/)
 await page.emulateMedia({colorScheme:'dark'})
 await expect(word).toHaveClass(/page-dark/)
 await expect(excel).toHaveClass(/univer-dark/)
 await page.emulateMedia({colorScheme:'light'})
 await expect(word).not.toHaveClass(/page-dark/)
 await expect(excel).not.toHaveClass(/univer-dark/)
 for(const [index,file] of files.entries()){
  await expect(frame(file.fileId).locator('html')).not.toHaveAttribute('data-doc-theme',/./)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),originals[index])
 }
})

test('workspace converts a PDF into named editable Office copies in the selected folder',{skip:!built,timeout:150000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+16
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 const token=f.alice.token,workspace=createWorkspaceService(f.transactions)
 await f.preferences.update(token,{language:'en',autoSave:false,showAssistant:false})
 const folder=await workspace.createFolder(token,{name:'Converted reports',parentId:null})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),
  nativeDocsDirectory:officeBrowserAsset('docs'),nativeSlidesDirectory:officeBrowserAsset('slides'),nativePdfDirectory:officeBrowserAsset('pdf'),
  slidesHost:{openSession:input=>openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})},...sheets,
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const pdf=await PDFDocument.create()
 const summary=pdf.addPage([600,800])
 summary.drawText('12.50 €',{x:65,y:470,size:14})
 summary.drawText('$0.0050',{x:65,y:590,size:14})
 summary.drawText('Quarterly revenue example',{x:65,y:710,size:18})
 const [tablePage]=await pdf.copyPages(await PDFDocument.load(await buildTablePdf()),[0])
 pdf.addPage(tablePage)
 const hebrewFont=await readFile(new URL('../../../docs/src/renderer/fonts/DavidGO-Regular.ttf',import.meta.url))
 // The PDF fixture positions glyphs left to right, including the two digits.
 const hebrewPdf=await buildMultilingualPdf(await loadPdfium(),hebrewFont,[{text:'ןאכ 25 םוכס',x:300,y:700}])
 const [hebrewPage]=await pdf.copyPages(await PDFDocument.load(hebrewPdf),[0])
 pdf.addPage(hebrewPage)
 const includeScan=process.env.DYOFFICE_TEST_PDF_OCR==='1'
 if(includeScan){
  const scan=await pdf.embedPng(await readFile(new URL('../../../../packages/pdf2docx/ocr-helper/fixtures/smoke-en.png',import.meta.url)))
  pdf.addPage([scan.width/2,scan.height/2]).drawImage(scan,{x:0,y:0,width:scan.width/2,height:scan.height/2})
 }
 const original=Buffer.from(await pdf.save()),{file}=await importFile(f,token,original,'Quarterly report.pdf')
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext({viewport:{width:1440,height:1000}})
 const limited=[]
 context.on('response',response=>{if(response.status()===429)limited.push(new URL(response.url()).pathname)})
 const page=await context.newPage()
 await context.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{
  headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password},
 })).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 const source=frame(file.fileId)
 await expect(source.locator('html')).toHaveAttribute('data-document-loading','ready')
 const selectFormat=async label=>{
  await source.getByRole('button',{name:'PDF Converter',exact:true}).click()
  await source.getByRole('button',{name:'PDF to '+label,exact:true}).click()
 }
 const destination=source.getByRole('dialog',{name:'Save a copy to your workspace'})
 await selectFormat('Word')
 await expect(destination.getByRole('textbox',{name:'File name'})).toHaveValue('Quarterly report.docx',{timeout:25000})
 await destination.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal((await f.files.listFiles(token)).files.length,1)

 const copies=[]
 let committed
 const finishes=[]
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(committed)return route.continue()
  const response=await route.fetch()
  assert.equal(response.status(),200)
  committed=(await response.json()).file
  await route.abort()
 })
 for(const [label,format,part] of [
  ['Word','docx','word/document.xml'],['Excel','xlsx','xl/worksheets/sheet1.xml'],['PPT','pptx','ppt/slides/slide1.xml'],
 ]){
  await page.getByRole('tab',{name:'Quarterly report.pdf',exact:true}).click()
  if(format==='pptx'){
   await source.getByRole('button',{name:'Pages',exact:true}).click()
   await source.getByRole('button',{name:'Rotate right',exact:true}).click()
   await expect(source.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
   await source.getByRole('button',{name:'Home',exact:true}).click()
  }
  await selectFormat(label)
  await destination.getByRole('textbox',{name:'File name'}).fill('Converted '+label)
  await destination.getByRole('combobox',{name:'Folder',exact:true}).selectOption(folder.id)
  await destination.getByRole('button',{name:'Save copy',exact:true}).click()
  if(format==='docx'){
   const confirm=source.getByRole('button',{name:'Confirm save outcome',exact:true})
   await expect(confirm).toBeVisible({timeout:30000})
   await confirm.click()
   await expect(page).toHaveURL(origin+'/#/file/'+committed.fileId)
   assert.deepEqual(finishes,[finishes[0],finishes[0]])
  }
  const tabName='Converted '+label+'.'+format
  await expect(page.getByRole('tab',{name:tabName,exact:true})).toHaveAttribute('aria-selected','true',{timeout:30000})
  const entry=(await workspace.listFiles(token,{folderId:folder.id})).files.find(item=>item.name===tabName)
  assert.ok(entry)
  const {file:saved}=await f.files.openFile(token,entry.id)
  const converted=await f.files.readFile(token,entry.id,saved.revision)
  const archive=await JSZip.loadAsync(converted)
  const document=await archive.file(part).async('string')
  if(format==='pptx'){
   assert.match(await archive.file('ppt/presentation.xml').async('string'),/<p:sldSz\b[^>]*cx="10160000"[^>]*cy="7620000"/)
   assert.match(document,/<p:pic>/)
   assert.ok(archive.file(/^ppt\/media\/[^/]+\.png$/).length)
  }else assert.match(document,/Quarterly revenue example/)
  const editor=frame(entry.id),html=editor.locator('html')
  await expect(html,tabName).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  copies.push({format,part,tabName,entry,saved,converted})
 }
 const displayedPrices=html=>html.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getSheetByName('Page 1')
  return ['A2','A3'].map(address=>{
   const cell=sheet.getRange(address)
   return [cell.getRawValue(),cell.getDisplayValue()]
  })
 })
 // Univer renders the space before the currency as a non-breaking space.
 const expectedPrices=[[0.005,'$0.0050'],[12.5,'12.50\u00a0€']]
 const marker='Reviewed converted report'
 const body='.tiptap.doc-page[contenteditable="true"]',notes='.notes-pane textarea'
 for(const {format,part,tabName,entry,saved,converted} of copies){
  const editor=frame(entry.id),html=editor.locator('html')
  await page.getByRole('tab',{name:tabName,exact:true}).click()
  if(format==='docx'){
   if(includeScan){
    const paragraph=editor.locator(body+' p').filter({hasText:/quick brown fox/i}).first()
    await paragraph.click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(' OCR verified')
   }
   const merged=editor.locator('td[colspan="2"]').filter({hasText:'wide merged cell'})
   await merged.click()
   await page.keyboard.press('End')
   await page.keyboard.insertText(' verified')
   await editor.locator(body).first().press('ControlOrMeta+Home')
   await page.keyboard.press('Enter')
   await page.keyboard.insertText(marker)
   await expect(editor.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
  }else if(format==='xlsx'){
   await expect.poll(()=>displayedPrices(html)).toEqual(expectedPrices)
   await html.evaluate(()=>{
    const workbook=window.__genofficeDebug.univerAPI.getActiveWorkbook()
    workbook.getActiveSheet().getRange('D4').setValue(517)
    workbook.getSheetByName('Page 2').getRange('B3').setValue('Verified total')
    workbook.setActiveSheet(workbook.getSheetByName('Page 3'))
   })
   const thirdCell=()=>html.evaluate(()=>{
    const cell=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A1')
    return [cell.getValue(),cell.getHorizontalAlignment()]
   })
   // Univer's facade calls HorizontalAlign.RIGHT 'normal'.
   await expect.poll(thirdCell).toEqual(['סכום 25 כאן','normal'])
   await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A1').setFontWeight('bold'))
  }else{
   const thumbs=editor.locator('.thumb')
   await thumbs.nth(1).click()
   const target=await html.evaluate(async()=>{
    const [,slide]=await window.slidesApi.getRenderSlides()
    const table=slide.nodes.find(node=>node.type==='table')
    const cell=table.cells.find(cell=>cell.row===1&&cell.col===1&&cell.gridSpan===2)
    return {x:(table.box.x+cell.x+cell.w/2)/slide.widthPx,y:(table.box.y+cell.y+cell.h/2)/slide.heightPx}
   })
   const stage=await editor.locator('.stage-rel').boundingBox()
   await page.mouse.dblclick(stage.x+target.x*stage.width,stage.y+target.y*stage.height)
   const cellEditor=editor.locator('.slide-text-editor')
   await expect(cellEditor).toBeFocused()
   await expect(cellEditor).toContainText(/wide\s*merged\s*cell/)
   await cellEditor.press('ControlOrMeta+a')
   await page.keyboard.insertText('Verified total')
   await cellEditor.press('Escape')
   await expect(cellEditor).toHaveCount(0)
   await thumbs.first().click()
   await editor.locator(notes).fill(marker)
   await editor.locator(notes).press('Tab')
  }
  await page.getByRole('tab',{name:tabName,exact:true}).focus()
  await page.keyboard.press('ControlOrMeta+s')
  const head=async()=>(await f.files.openFile(token,entry.id)).file.revision
  await expect.poll(head,{timeout:30000}).not.toBe(saved.revision)
  const edited=await JSZip.loadAsync(await f.files.readFile(token,entry.id,await head()))
  const xml=await edited.file(part).async('string')
  if(format==='docx'){
   assert.match(xml,/Quarterly revenue example/)
   assert.ok(xml.includes(marker))
   assert.match(xml,/<w:gridSpan w:val="2"\s*\/>/)
   assert.ok(xml.includes('wide merged cell verified'))
  }else if(format==='xlsx'){
   const tableSheet=await edited.file('xl/worksheets/sheet2.xml').async('string')
   const rtlSheet=await edited.file('xl/worksheets/sheet3.xml').async('string')
   assert.match(rtlSheet,/סכום 25 כאן/)
   const styleIndex=Number(rtlSheet.match(/<c\b[^>]*\br="A1"[^>]*\bs="(\d+)"/)[1])
   const styles=await edited.file('xl/styles.xml').async('string')
   const cellXfs=styles.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)[1]
   assert.match(cellXfs.match(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g)[styleIndex],/readingOrder="2"/)
   assert.match(tableSheet,/<mergeCell ref="B3:C3"\s*\/>/)
   assert.match(xml,/<c\b[^>]*\br="D4"[^>]*>\s*<v>517<\/v>/)
  }else{
   assert.match(xml,/<p:pic>/)
   const tableSlide=await edited.file('ppt/slides/slide2.xml').async('string')
   assert.match(tableSlide,/<a:tc\b[^>]*gridSpan="2"[^>]*>(?:(?!<\/a:tc>)[\s\S])*Verified total/)
   assert.ok((await edited.file('ppt/notesSlides/notesSlide1.xml').async('string')).includes(marker))
  }
  assert.deepEqual(await f.files.readFile(token,entry.id,saved.revision),converted)
 }
 assert.equal((await f.files.listFiles(token)).files.length,4)
 await page.getByRole('tab',{name:'Quarterly report.pdf',exact:true}).click()
 await expect(source.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 assert.equal((await f.files.openFile(token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(token,file.fileId,file.revision),original)
 await page.close()
 for(const {format,entry} of copies){
  const reopened=await context.newPage()
  await stubHomeHero(reopened)
  await reopened.goto(origin+'/#/file/'+entry.id)
  const copy=reopened.frameLocator(`iframe[data-document-id="${entry.id}"]`)
  await expect(copy.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  if(format==='docx'){
   if(includeScan)await expect(copy.locator(body+' p').filter({hasText:/quick brown fox/i}).first()).toContainText('OCR verified')
   await expect(copy.locator('.tiptap.doc-page').first()).toContainText(marker)
   await expect(copy.locator('td[colspan="2"]').filter({hasText:'wide merged cell verified'})).toHaveCount(1)
  }else if(format==='xlsx'){
   await expect.poll(()=>displayedPrices(copy.locator('html'))).toEqual(expectedPrices)
   await expect.poll(()=>copy.locator('html').evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getSheetByName('Page 1').getRange('D4').getValue())).toBe(517)
   await expect.poll(()=>copy.locator('html').evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getSheetByName('Page 2').getRange('B3').getValue())).toBe('Verified total')
   await copy.locator('html').evaluate(()=>{
    const workbook=window.__genofficeDebug.univerAPI.getActiveWorkbook()
    workbook.setActiveSheet(workbook.getSheetByName('Page 3'))
   })
   await expect.poll(()=>copy.locator('html').evaluate(()=>{
    const cell=window.__genofficeDebug.univerAPI.getActiveWorkbook().getSheetByName('Page 3').getRange('A1')
    return [cell.getValue(),cell.getHorizontalAlignment(),cell.getCellStyleData()?.bl]
   })).toEqual(['סכום 25 כאן','normal',1])
  }else{
   await expect(copy.locator(notes)).toHaveValue(marker)
   const rtl=await copy.locator('html').evaluate(async()=>{
    const slides=await window.slidesApi.getRenderSlides()
    const line=slides[2].nodes.find(node=>node.text?.lines.length).text.lines[0]
    return {direction:line.rtl,alignment:line.align,runs:line.runs.filter(run=>run.text.trim()).map(run=>[run.text,!!run.rtl])}
   })
   assert.deepEqual(rtl,{direction:true,alignment:'right',runs:[['כאן',true],['25',false],['סכום',true]]})
   const cells=await copy.locator('html').evaluate(async()=>{
    const slides=await window.slidesApi.getRenderSlides()
    return slides[1].nodes.find(node=>node.type==='table').cells.map(cell=>cell.text?.lines.flatMap(line=>line.runs.map(run=>run.text)).join(''))
   })
   assert.ok(cells.includes('Verified total'))
  }
  await reopened.close()
 }
 assert.deepEqual(limited,[])
})

test('workspace PowerPoint exports a named PDF to a folder and confirms a separate PPTX copy',{skip:!built,timeout:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+17
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 const token=f.alice.token,workspace=createWorkspaceService(f.transactions)
 await f.preferences.update(token,{language:'en',autoSave:false,showAssistant:false})
 const sourceFolder=await workspace.createFolder(token,{name:'Presentations',parentId:null})
 const folder=await workspace.createFolder(token,{name:'Published PDF',parentId:null})
 const deck=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const hidden='ppt/slides/slide2.xml'
 deck.file(hidden,(await deck.file(hidden).async('string')).replace(/<p:sld(?=\s)/,'<p:sld show="0"'))
 const title='ppt/slides/slide1.xml'
 deck.file(title,(await deck.file(title).async('string')).replace('<a:t></a:t>','<a:t>审阅意见</a:t>'))
 const original=await deck.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,token,original,'Board review.pptx')
 await workspace.moveFile(token,file.fileId,{folderId:sourceFolder.id})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),
  nativeSlidesDirectory:officeBrowserAsset('slides'),nativePdfDirectory:officeBrowserAsset('pdf'),
  slidesHost:{openSession:input=>openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})},
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true})
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{
  headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password},
 })).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 const source=frame(file.fileId)
 await expect(source.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const notes=source.locator('.notes-pane textarea')
 await notes.fill('Unsaved review note')
 const exportPdf=async()=>{
  await source.locator('.ribbon-tab-file').click()
  await source.getByRole('button',{name:'Export as PDF…',exact:true}).click()
 }
 const destination=source.getByRole('dialog',{name:'Save a copy to your workspace'})
 const name=destination.getByRole('textbox',{name:'File name'})
 const location=destination.getByRole('combobox',{name:'Folder',exact:true})
 await exportPdf()
 await expect(name).toHaveValue('Board review.pdf',{timeout:6000})
 await expect(location).toHaveValue(sourceFolder.id)
 await destination.getByRole('button',{name:'Cancel',exact:true}).click()
 assert.equal((await f.files.listFiles(token)).files.length,1)
 await exportPdf()
 await name.fill('Local review')
 const [download]=await Promise.all([
  page.waitForEvent('download'),
  destination.getByRole('button',{name:'Download PDF',exact:true}).click(),
 ])
 assert.equal(download.suggestedFilename(),'Local review.pdf')
 const local=await PDFDocument.load(await readFile(await download.path()))
 assert.equal(local.getTitle(),'Local review')
 assert.equal(local.getPageCount(),1)
 assert.deepEqual(local.getPage(0).getSize(),{width:13.333*72,height:7.5*72})
 assert.equal((await f.files.listFiles(token)).files.length,1)
 await expect(source.locator('.status-msg')).toContainText('Local review.pdf')

 const uploads=[]
 const trackUpload=request=>{if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/v1/files/uploads')uploads.push(request.url())}
 page.on('request',trackUpload)
 const missingLinks=route=>route.fulfill({status:503,body:''})
 await page.route('**/slides/links',missingLinks)
 await exportPdf()
 await name.fill('Board proof')
 await location.selectOption(folder.id)
 await destination.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(source.locator('.status-msg')).toContainText('PDF export failed')
 assert.deepEqual(uploads,[])
 assert.deepEqual((await workspace.listFiles(token,{folderId:folder.id})).files,[])
 await page.unroute('**/slides/links',missingLinks)
 page.off('request',trackUpload)

 let blockedFonts=0
 await page.route('**/*NotoSansCJKsc-Regular-subset*',route=>{blockedFonts++;return route.abort()})
 let committed
 const finishes=[]
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(committed)return route.continue()
  const response=await route.fetch()
  assert.equal(response.status(),200)
  committed=(await response.json()).file
  await route.abort()
 })
 await exportPdf()
 const copyTitle='Board proof '+'x'.repeat(180)+' & 终稿📈'
 await name.fill(copyTitle)
 await location.selectOption(folder.id)
 await destination.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=source.getByRole('button',{name:'Confirm PDF save',exact:true})
 await expect(confirm).toBeVisible({timeout:25000})
 await confirm.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await expect(destination).toHaveCount(0)
 await confirm.click()
 await expect(page).toHaveURL(origin+'/#/file/'+committed.fileId)
 await expect(frame(committed.fileId).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 const files=(await workspace.listFiles(token,{folderId:folder.id})).files
 assert.deepEqual(files.map(item=>[item.id,item.name]),[[committed.fileId,copyTitle+'.pdf']])
 const outputBytes=await f.files.readFile(token,committed.fileId,committed.revision)
 const {renderPdfPages}=await import('../../server/src/pdf/raster.mjs')
 const report=await renderPdfPages(outputBytes)
 assert.match(report.pages[0].text,/Acceptance title/)
 assert.ok(blockedFonts>0)
 assert.match(report.pages[0].text,/审阅意见/)
 const output=await PDFDocument.load(outputBytes)
 assert.equal(output.getTitle(),copyTitle)
 assert.equal(output.getPageCount(),1)
 assert.deepEqual(output.getPage(0).getSize(),local.getPage(0).getSize())
 await page.getByRole('tab',{name:'Board review.pptx',exact:true}).click()
 await expect(notes).toHaveValue('Unsaved review note')
 await expect(source.locator('button.qa-btn[aria-label^="Save"]')).toBeEnabled()
 committed=undefined
 await notes.focus()
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await name.fill('Board working copy')
 await location.selectOption(folder.id)
 await destination.getByRole('button',{name:'Save copy',exact:true}).click()
 await source.getByRole('button',{name:'Confirm PowerPoint copy',exact:true}).click()
 await expect(source.getByText('Saved copy: Board working copy.pptx',{exact:true})).toBeVisible()
 await expect(page.getByRole('tab',{name:'Board review.pptx',exact:true})).toHaveAttribute('aria-selected','true')
 assert.deepEqual(finishes,[finishes[0],finishes[0],finishes[2],finishes[2]])
 assert.notEqual(finishes[0],finishes[2])
 const workingCopy=(await workspace.listFiles(token,{folderId:folder.id})).files.find(item=>item.id===committed.fileId)
 assert.equal(workingCopy?.name,'Board working copy.pptx')
 const savedDeck=await JSZip.loadAsync(await f.files.readFile(token,committed.fileId,committed.revision))
 assert.match(await savedDeck.file('ppt/notesSlides/notesSlide1.xml').async('string'),/Unsaved review note/)
 assert.equal((await f.files.openFile(token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(token,file.fileId,file.revision),original)
})

async function workspaceWithFourNativeEditors(t){
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),
  DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,rateLimit:{max:5000,windowMs:60000},localShellDirectory:officeBrowserAsset('local-shell'),
  nativeDocsDirectory:officeBrowserAsset('docs'),nativeSlidesDirectory:officeBrowserAsset('slides'),
  nativePdfDirectory:officeBrowserAsset('pdf'),
  slidesHost:{openSession:input=>openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})},
  ...sheets,
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})

 const pdf=await PDFDocument.create()
 pdf.addPage([240,300]).drawText('Workspace print PDF')
 const cases=[
  ['docx',await docxBytes(),'.modal.print-dialog'],
  ['xlsx',await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)),'.format-cells-dialog.print-dialog'],
  ['pptx',await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)),'.modal.print-dialog'],
  ['pdf',Buffer.from(await pdf.save()),'.pdf-modal[role="dialog"][aria-label="Print"]'],
 ]
 const documents=[]
 for(const [format,bytes,dialog] of cases){
  const name='workspace-print.'+format
  const {file}=await importFile(f,f.alice.token,bytes,name)
  documents.push({format,name,file,dialog})
 }
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1050}})
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 const cancelUpload=async()=>{
  await expect(upload).toBeVisible()
  await upload.getByRole('button',{name:'取消',exact:true}).press('Enter')
  await expect(upload).toBeHidden()
 }
 const editorFrame=({file})=>page.locator(`.workspace-document-frame[data-document-id="${file.fileId}"]`)
 const frame=document=>editorFrame(document).contentFrame()
 const tabFor=documentName=>page.getByRole('tab',{name:documentName,exact:true})
 const tabMenuItem=async(documentName,label)=>{
  await tabFor(documentName).click({button:'right'})
  return page.getByRole('menuitem',{name:label,exact:true})
 }
 const openFromFileMenu=async document=>{
  const editor=frame(document)
  await editor.getByRole('button',{name:'File',exact:true}).click()
  const open=editor.getByRole('button',{name:/^Open…/})
  await expect(open,document.name).toBeEnabled()
  await open.click()
  await expect(upload,document.name).toBeVisible()
 }
 const openDocuments=async(selected=documents)=>{
  for(const document of selected){
   await page.evaluate(id=>{location.hash='#/file/'+id},document.file.fileId)
   await expect(frame(document).locator('html'),document.name).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  }
 }
 return {f,documents,page,upload,editorFrame,frame,tabFor,tabMenuItem,openFromFileMenu,cancelUpload,openDocuments}
}

test('workspace file menus and shortcuts target the active native editor',{skip:!built,timeout:210000},async t=>{
 const {f,documents,page,editorFrame,frame,tabFor,tabMenuItem,openFromFileMenu,cancelUpload,openDocuments}=await workspaceWithFourNativeEditors(t)
 await page.keyboard.press('ControlOrMeta+o')
 await cancelUpload()
 await openDocuments()
 const openFromEditor=async document=>{
  await frame(document).locator('button:enabled:visible').first().focus()
  await expect(editorFrame(document),document.name).toBeFocused()
  await page.keyboard.press('ControlOrMeta+o')
 }
 for(const document of documents){
  const tab=page.getByRole('tab',{name:document.name,exact:true})
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected','true')
  await expect(page.locator(`.workspace-document[data-file-id="${document.file.fileId}"] .document-loading-content`)).toHaveAttribute('data-loading','false')
  await tab.focus()
  await expect(tab).toBeFocused()
  if(document.format==='docx'||document.format==='pptx'){
   const find=frame(document).locator('.find-panel input:visible').first()
   await page.keyboard.press('ControlOrMeta+f')
   await expect(find,document.name).toBeFocused()
   if(document.format==='docx'){
    await find.fill('A filler 18')
    await expect(frame(document).locator('.find-count')).toHaveText('1/1')
   }else{
    await find.fill('Acceptance title')
    await find.press('Enter')
    const position=frame(document).locator('.find-panel-status')
    await expect(position).toHaveText('1 of 2')
    await find.press('Enter')
    await expect(position).toHaveText('2 of 2')
   }
   await find.press('Escape')
   await expect(find).toHaveCount(0)
   await tab.focus()
   const zoom=frame(document).locator('.zoom-value:visible')
   await page.keyboard.press('ControlOrMeta+0')
   await expect(zoom).toHaveText('100%')
   await page.keyboard.press('ControlOrMeta+Equal')
   const percent=async()=>Number.parseInt(await zoom.innerText(),10)
   await expect.poll(percent).toBeGreaterThan(100)
   await frame(document).locator('button:enabled:visible').first().focus()
   await expect(editorFrame(document),document.name).toBeFocused()
   await page.keyboard.press('ControlOrMeta+0')
   await expect(zoom).toHaveText('100%')
   await page.keyboard.press('ControlOrMeta+Minus')
   await expect.poll(percent).toBeLessThan(100)
   await page.keyboard.press('ControlOrMeta+0')
   await expect(zoom).toHaveText('100%')
   await tab.focus()
  }
  if(document.format==='xlsx'){
   const panel=frame(document).locator('.find-replace-panel')
   const find=panel.locator('input[list="fr-find-history"]')
   await page.keyboard.press('ControlOrMeta+f')
   await expect(find).toBeFocused()
   await find.fill('Revenue')
   await panel.getByRole('button',{name:'Find All',exact:true}).click()
   await expect(panel.locator('tbody td')).toHaveText(['Acceptance','A1','Revenue'])
   await find.press('Escape')
   await expect(panel).toHaveCount(0)
   await tab.focus()
  }
  if(document.format==='pdf'){
   const zoom=frame(document).locator('.zoom-value:visible')
   const percent=async()=>Number.parseInt(await zoom.innerText(),10)
   await frame(document).locator('button:enabled:visible').first().focus()
   await page.keyboard.press('ControlOrMeta+0')
   const fitWidth=await percent()
   await tab.focus()
   await page.keyboard.press('ControlOrMeta+Minus')
   await expect.poll(percent).toBeLessThan(fitWidth)
   const smaller=await percent()
   await page.keyboard.press('ControlOrMeta+Equal')
   await expect.poll(percent).toBeGreaterThan(smaller)
   await page.keyboard.press('ControlOrMeta+Minus')
   await expect.poll(percent).toBe(smaller)
   await page.keyboard.press('ControlOrMeta+0')
   await expect.poll(percent).toBe(fitWidth)
   const search=frame(document).locator('.pdf-search-input')
   await page.keyboard.press('ControlOrMeta+f')
   await expect(search).toBeFocused()
   await search.fill('Workspace')
   await expect(frame(document).locator('.pdf-search-count')).toHaveText('1 / 1')
   await search.press('Escape')
   await expect(search).toHaveCount(0)
   await tab.focus()
  }
  await page.keyboard.press('ControlOrMeta+p')
  const dialog=frame(document).locator(document.dialog)
  await expect(dialog,document.name).toBeVisible({timeout:30000})
  for(const inactive of documents.filter(item=>item!==document)){
   await expect(frame(inactive).locator(inactive.dialog),inactive.name).toHaveCount(0)
  }
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(dialog).toBeHidden()
  await tab.focus()
  await page.keyboard.press('ControlOrMeta+Shift+s')
  const copyDialog=frame(document).getByRole('dialog',{name:'Save a copy to your workspace'})
  await expect(copyDialog.getByRole('textbox',{name:'File name'}),document.name).toHaveValue(document.name)
  for(const inactive of documents.filter(item=>item!==document)){
   await expect(frame(inactive).getByRole('dialog',{name:'Save a copy to your workspace'}),inactive.name).toHaveCount(0)
  }
  await copyDialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(copyDialog).toHaveCount(0)
  await tabFor('首页').click()
  await (await tabMenuItem(document.name,'打印…')).click()
  await expect(tab).toHaveAttribute('aria-selected','true')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(dialog).toBeHidden()
  await tabFor('首页').click()
  await (await tabMenuItem(document.name,'另存为…')).click()
  await expect(tab).toHaveAttribute('aria-selected','true')
  await expect(copyDialog.getByRole('textbox',{name:'File name'})).toHaveValue(document.name)
  await copyDialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(copyDialog).toHaveCount(0)
  await openFromEditor(document)
  await cancelUpload()
  await openFromFileMenu(document)
  await cancelUpload()
  await expect(tab).toHaveAttribute('aria-selected','true')
  assert.equal((await f.files.openFile(f.alice.token,document.file.fileId)).file.revision,document.file.revision)
 }
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,documents.length)
})

for(const mac of [false,true])test(`workspace Word Go To navigates pages with the ${mac?'Mac':'Windows'} shortcut`,{skip:!built,timeout:90000},async t=>{
 const {f,documents,page,frame,tabFor,openDocuments}=await workspaceWithFourNativeEditors(t)
 const [word]=documents
 await page.addInitScript(platform=>Object.defineProperty(navigator,'platform',{value:platform}),mac?'MacIntel':'Win32')
 await page.reload()
 await openDocuments([word])
 const editor=frame(word),tab=tabFor(word.name),panel=editor.locator('.find-panel')
 await tab.focus()
 await page.keyboard.press(mac?'Alt+Meta+g':'Control+g')
 await expect(panel.getByRole('tab',{name:'Go To',exact:true})).toHaveAttribute('aria-selected','true')
 const destination=panel.locator('.find-goto-input')
 await expect(destination).toBeFocused()
 const currentPage=editor.locator('.status-page')
 await destination.fill('3')
 await destination.press('Enter')
 await expect(currentPage).toHaveText(/^Page 3 of /)
 await destination.fill('1')
 await destination.press('Enter')
 await expect(currentPage).toHaveText(/^Page 1 of /)
 await destination.press('Escape')
 await expect(panel).toHaveCount(0)
 assert.equal((await f.files.openFile(f.alice.token,word.file.fileId)).file.revision,word.file.revision)
})

test('workspace Replace updates and reopens Word and Excel revisions',{skip:!built,timeout:150000},async t=>{
 const {f,documents,page,frame,tabFor,openDocuments}=await workspaceWithFourNativeEditors(t)
 const [word,sheet]=documents
 await openDocuments([word,sheet])
 for(const doc of [word,sheet]){
  const isWord=doc===word,editor=frame(doc),tab=tabFor(doc.name)
  await tab.click()
  await tab.focus()
  await page.keyboard.press('Control+h')
  const panel=editor.locator(isWord?'.find-panel':'.find-replace-panel')
  await expect(panel.getByRole('tab',{name:'Replace',exact:true})).toHaveAttribute('aria-selected','true')
  const fields=panel.getByRole('textbox').or(panel.getByRole('combobox'))
  await fields.first().fill(isWord?'A filler 18':'Revenue')
  await fields.nth(1).fill(isWord?'Reviewed paragraph':'Reviewed revenue')
  await panel.getByRole('button',{name:'Replace All',exact:true}).click()
  if(isWord)await expect(editor.locator('.tiptap.doc-page').filter({hasText:'Reviewed paragraph'}).first()).toBeVisible()
  else await expect(panel.getByRole('status')).toHaveText('Replaced 1 occurrence(s)')
  await fields.first().press('Escape')
  await expect(panel).toHaveCount(0)
  const head=async()=>(await f.files.openFile(f.alice.token,doc.file.fileId)).file.revision
  assert.equal(await head(),doc.file.revision)
  await tab.focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(head,{timeout:30000}).not.toBe(doc.file.revision)
 }
 await page.reload()
 await openDocuments([word,sheet])
 await expect(frame(word).locator('.tiptap.doc-page').filter({hasText:'Reviewed paragraph'}).first()).toHaveCount(1)
 await expect.poll(()=>frame(sheet).locator('html').evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A1').getValue())).toBe('Reviewed revenue')
})

test('workspace saves four native formats and recovers tabs and drafts',{skip:!built,timeout:210000},async t=>{
 const {f,documents,page,upload,editorFrame,frame,tabFor,tabMenuItem,openFromFileMenu,openDocuments}=await workspaceWithFourNativeEditors(t)
 await openDocuments()
 const heads=new Map(documents.map(({file})=>[file.fileId,file.revision]))
 const revision=async id=>(await f.files.openFile(f.alice.token,id)).file.revision
 for(const document of documents){
  const {file,format}=document
  const tab=page.getByRole('tab',{name:document.name,exact:true})
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected','true')
  await expect(editorFrame(document)).toBeVisible()
  const editor=frame(document)
  let verify
  if(format==='docx'){
   const body=editor.locator('.tiptap.doc-page[contenteditable="true"]').first()
   await body.click()
   await page.keyboard.press('ControlOrMeta+Home')
   await page.keyboard.insertText('Saved from workspace tab')
   await page.keyboard.press('Enter')
   await expect(editor.locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
   verify=async bytes=>assert.match(await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string'),/Saved from workspace tab/)
  }else if(format==='xlsx'){
   const html=editor.locator('html')
   const value=()=>html.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue())
   await expect.poll(value).toBe(12.5)
   await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(21.25))
   await expect.poll(value).toBe(21.25)
   verify=async bytes=>assert.match(await (await JSZip.loadAsync(bytes)).file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*\br="A2"[^>]*>\s*<v>21\.25<\/v>/)
  }else if(format==='pptx'){
   await editor.getByRole('button',{name:'Design',exact:true}).click()
   await editor.getByRole('button',{name:'Slide Size',exact:true}).click()
   const resized=page.waitForResponse(response=>response.url().endsWith('/slides/slides')&&response.status()===200)
   await editor.getByRole('button',{name:'Standard (4:3)',exact:true}).click()
   await (await resized).finished()
   await expect.poll(()=>editor.locator('html').evaluate(()=>window.slidesApi.getSlideSize())).toEqual({cx:9144000,cy:6858000})
   await expect.poll(()=>editor.locator('html').evaluate(()=>window.slidesApi.isDirty())).toBe(true)
   verify=async bytes=>assert.match(await (await JSZip.loadAsync(bytes)).file('ppt/presentation.xml').async('string'),/<p:sldSz\b[^>]*\bcx="9144000"[^>]*\bcy="6858000"/)
  }else{
   await editor.getByRole('button',{name:'Pages',exact:true}).click()
   await editor.getByRole('button',{name:'Rotate right',exact:true}).click()
   await expect(editor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
   verify=async bytes=>assert.equal((await PDFDocument.load(bytes)).getPage(0).getRotation().angle,90)
  }
  assert.equal(await revision(file.fileId),file.revision)
  const started=performance.now(),requests=[]
  const path='/api/v1/files/'+file.fileId+'/'
  const record=(request,outcome)=>{
   const pathname=new URL(request.url()).pathname
   if(request.method()!=='POST'||!pathname.startsWith(path))return
   const endpoint=pathname.slice(path.length)
   if(['commits','uploads','sheets/uploads','slides/uploads','pdf/apply-ops/uploads'].includes(endpoint)){
    requests.push([Math.round(performance.now()-started),endpoint,outcome])
   }
  }
  const sent=request=>record(request,'sent')
  const received=response=>record(response.request(),response.status())
  const failed=request=>record(request,'failed')
  page.on('request',sent).on('response',received).on('requestfailed',failed)
  await editor.locator('html').evaluate(()=>{
   window.__testSaveAccepted=null
   window.addEventListener('dyoffice-save-document',event=>{
    queueMicrotask(()=>{window.__testSaveAccepted=event.defaultPrevented})
   },{once:true})
  })
  await tab.focus()
  await expect(tab).toBeFocused()
  if(format==='pdf'||format==='pptx'){
   await tabFor('首页').click()
   await (await tabMenuItem(document.name,'保存')).click()
   await expect(tab).toHaveAttribute('aria-selected','true')
  }else await page.keyboard.press('ControlOrMeta+s')
  try{
   await expect.poll(()=>revision(file.fileId),{message:document.name,timeout:30000}).not.toBe(file.revision)
  }catch(error){
   const state=await editorFrame(document).evaluate(frame=>{
    const root=frame.contentDocument
    return {accepted:frame.contentWindow?.__testSaveAccepted,loading:root?.documentElement.dataset.documentLoading,
     status:root?.querySelector('.status-msg')?.textContent?.slice(0,160),tab:frame.ownerDocument.querySelector('[role=tab][aria-selected=true]')?.getAttribute('aria-label')}
   },undefined,{timeout:2000}).catch(()=>({frameUnavailable:true}))
   t.diagnostic(JSON.stringify({format,state,requests}))
   throw error
  }finally{
   page.off('request',sent).off('response',received).off('requestfailed',failed)
  }
  const saved=await revision(file.fileId)
  await verify(await f.files.readFile(f.alice.token,file.fileId,saved))
  heads.set(file.fileId,saved)
  for(const [id,expected] of heads)assert.equal(await revision(id),expected)
 }
 await expect(page.getByRole('tab',{name:documents.at(-1).name,exact:true})).toHaveAttribute('aria-selected','true')
 const name='shortcut-open.docx'
 await openFromFileMenu(documents.at(-1))
 await upload.locator('input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer:await docxBytes()})
 await upload.getByRole('button',{name:/^开始上传/}).click()
 await expect(upload).toContainText('已上传并打开',{timeout:15000})
 await upload.getByRole('button',{name:'完成',exact:true}).click()
 await expect(page.getByRole('tab',{name,exact:true})).toHaveAttribute('aria-selected','true')
 await expect(page.frameLocator(`iframe[title="${name}"]`).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(page.getByRole('tab',{name:documents.at(-1).name,exact:true})).toHaveAttribute('aria-selected','false')
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,documents.length+1)

 const [word,sheetTab,slides,pdfTab]=documents
 await tabFor(pdfTab.name).click()
 const pdfEditor=frame(pdfTab)
 await pdfEditor.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const pdfRevision=heads.get(pdfTab.file.fileId)
 assert.equal(await revision(pdfTab.file.fileId),pdfRevision)

 async function closeRightWithPrompt(accept){
  const move=await tabMenuItem(sheetTab.name,'关闭右侧页签')
  const pendingPrompt=page.waitForEvent('dialog',{timeout:15000})
  const click=move.click()
  const dialog=await pendingPrompt
  assert.equal(dialog.message(),`Save changes to “${pdfTab.name}” before closing? Cancel to keep this tab open.`)
  if(accept)await dialog.accept()
  else await dialog.dismiss()
  await click
 }
 await closeRightWithPrompt(false)
 await expect(tabFor(slides.name)).toHaveCount(0)
 await expect(tabFor(pdfTab.name)).toBeVisible()
 await expect(tabFor(name)).toBeVisible()
 assert.equal(await revision(pdfTab.file.fileId),pdfRevision)
 await closeRightWithPrompt(true)
 await expect.poll(()=>revision(pdfTab.file.fileId),{timeout:30000}).not.toBe(pdfRevision)
 try{await expect(tabFor(pdfTab.name)).toHaveCount(0,{timeout:15000})}catch(error){
  t.diagnostic(JSON.stringify(await pdfEditor.locator('.dyoffice-pdf-persistence-state').evaluate(node=>({dirty:node.dataset.dirty,text:node.textContent,attention:node.dataset.attention}))))
  throw error
 }
 await expect(tabFor(name)).toHaveCount(0)
 const closedPdf=await f.files.readFile(f.alice.token,pdfTab.file.fileId,await revision(pdfTab.file.fileId))
 assert.equal((await PDFDocument.load(closedPdf)).getPage(0).getRotation().angle,180)

 await (await tabMenuItem(sheetTab.name,'关闭其他页签')).click()
 await expect(tabFor(word.name)).toHaveCount(0)
 await expect(tabFor(sheetTab.name)).toBeVisible()
 await (await tabMenuItem(sheetTab.name,'关闭所有页签')).click()
 await expect(tabFor('首页')).toHaveAttribute('aria-selected','true')
 await expect(page.locator('.workspace-document-frame')).toHaveCount(0)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,documents.length+1)
 await f.files.trashFile(f.alice.token,sheetTab.file.fileId)
 let renamed='renamed-before-reopen.docx'
 await f.files.renameFile(f.alice.token,word.file.fileId,renamed)
 await (await tabMenuItem('首页','重新打开已关闭的页签')).click()
 await expect(tabFor(renamed)).toHaveAttribute('aria-selected','true',{timeout:15000})
 await expect(tabFor(sheetTab.name)).toHaveCount(0)
 await expect(frame(word).locator('.tiptap.doc-page')).toContainText('Saved from workspace tab',{timeout:30000})
 assert.equal(await revision(word.file.fileId),heads.get(word.file.fileId))
 await (await tabMenuItem(renamed,'重新打开已关闭的页签')).click()
 await expect(tabFor(name)).toHaveAttribute('aria-selected','true',{timeout:15000})
 const tabOrder=()=>page.getByRole('tablist').getByRole('tab')
 const activeFrame=page.locator(`iframe[title="${name}"]`)
 await activeFrame.evaluate(frame=>{frame.dataset.moveProbe='same-instance'})
 const moveLeft=await tabMenuItem(name,'向左移动')
 await expect(page.getByRole('menuitem',{name:'向右移动',exact:true})).toHaveAttribute('aria-disabled','true')
 await moveLeft.click()
 await expect.poll(()=>tabOrder().evaluateAll(tabs=>tabs.map(tab=>tab.getAttribute('aria-label')))).toEqual(['首页',name,renamed])
 await (await tabMenuItem(name,'向右移动')).click()
 await expect.poll(()=>tabOrder().evaluateAll(tabs=>tabs.map(tab=>tab.getAttribute('aria-label')))).toEqual(['首页',renamed,name])
 await (await tabMenuItem(renamed,'向右移动')).click()
 await expect.poll(()=>tabOrder().evaluateAll(tabs=>tabs.map(tab=>tab.getAttribute('aria-label')))).toEqual(['首页',name,renamed])
 await expect(tabFor(name)).toHaveAttribute('aria-selected','true')
 await expect(activeFrame).toHaveAttribute('data-move-probe','same-instance')
 await page.reload()
 await expect.poll(()=>tabOrder().evaluateAll(tabs=>tabs.map(tab=>tab.getAttribute('aria-label'))),{timeout:15000}).toEqual(['首页',name,renamed])
 await expect(tabFor(name)).toHaveAttribute('aria-selected','true')
 await expect(editorFrame(word)).toHaveCount(0)
 await (await tabMenuItem(renamed,'打印…')).click()
 await expect(tabFor(renamed)).toHaveAttribute('aria-selected','true')
 const dormantPrint=frame(word).locator(word.dialog)
 await expect(dormantPrint).toBeVisible({timeout:30000})
 await dormantPrint.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(dormantPrint).toBeHidden()

 await tabFor('首页').click()
 const recent=(filename)=>page.locator('.recent-row').filter({has:page.getByText(filename,{exact:true})})
 await recent(renamed).locator('.more-btn').click()
 await page.getByRole('menuitem',{name:'Duplicate',exact:true}).click()
 const copyName='renamed-before-reopen Copy.docx'
 await expect(recent(copyName)).toBeVisible({timeout:15000})
 const sourceBytes=await f.files.readFile(f.alice.token,word.file.fileId,heads.get(word.file.fileId))
 const copies=async()=>(await f.files.listFiles(f.alice.token)).files.filter(file=>file.name.startsWith('renamed-before-reopen Copy'))
 const [copy]=await copies()
 assert.equal(copy.name,copyName)
 assert.deepEqual(await f.files.readFile(f.alice.token,copy.id,copy.revision),sourceBytes)

 const finishPattern='**/duplicate/*/finish'
 let publishedStatus,publishedUrl
 await page.route(finishPattern,async route=>{
  publishedUrl=route.request().url()
  publishedStatus=(await route.fetch()).status()
  await route.abort('failed')
 },{times:1})
 await (await tabMenuItem(renamed,'创建副本')).click()
 await expect(page.locator('.web-notice')).toContainText('副本尚未确认，请再次执行创建副本以核对结果。',{timeout:15000})
 assert.equal(publishedStatus,200)
 assert.equal((await copies()).length,2)
 const confirmed=page.waitForResponse(response=>response.url()===publishedUrl&&response.status()===200)
 await (await tabMenuItem(renamed,'创建副本')).click()
 await confirmed
 await expect(page.locator('.web-notice')).toHaveCount(0)
 await expect(recent('renamed-before-reopen Copy 2.docx')).toBeVisible({timeout:15000})
 assert.equal((await copies()).length,2)
 assert.equal(await revision(word.file.fileId),heads.get(word.file.fileId))

 await tabFor(renamed).click()
 const draft=frame(word).locator('.tiptap.doc-page[contenteditable="true"]').first()
 await draft.click()
 await page.keyboard.press('ControlOrMeta+Home')
 await page.keyboard.insertText('Draft kept through tab rename')
 await expect(frame(word).locator('.dyoffice-docs-persistence-state')).toHaveAttribute('data-dirty','true')
 await (await tabMenuItem(renamed,'重命名')).click()
 const renameInput=page.locator('.tab-rename-input')
 await expect(renameInput).toHaveValue(renamed)
 await renameInput.fill('invalid.xlsx')
 await renameInput.press('Enter')
 await expect(page.locator('.web-notice')).toBeVisible()
 await expect(tabFor(renamed)).toHaveAttribute('aria-selected','true')
 await tabFor(renamed).dblclick()
 await expect(renameInput).toHaveValue(renamed)
 await renameInput.fill('Cancelled rename')
 await renameInput.press('Escape')
 await expect(renameInput).toHaveCount(0)
 await expect(tabFor(renamed)).toBeVisible()
 await (await tabMenuItem(renamed,'重命名')).click()
 await renameInput.fill('renamed-with-draft')
 await renameInput.press('Enter')
 renamed='renamed-with-draft.docx'
 await expect(tabFor(renamed)).toHaveAttribute('aria-selected','true')
 await expect(draft).toContainText('Draft kept through tab rename')
 assert.equal((await f.files.openFile(f.alice.token,word.file.fileId)).name,renamed)
 assert.equal(await revision(word.file.fileId),heads.get(word.file.fileId))

 const workspace=createWorkspaceService(f.transactions)
 const project=await workspace.createFolder(f.alice.token,{name:'Tab Reveal Project',parentId:null})
 const reports=await workspace.createFolder(f.alice.token,{name:'Tab Reveal Reports',parentId:project.id})
 await workspace.moveFile(f.alice.token,word.file.fileId,{folderId:reports.id})
 await tabFor(name).click()
 const reveal=await tabMenuItem(renamed,'打开所在文件夹')
 await expect(reveal).toBeVisible()
 await reveal.click()
 await expect(tabFor('首页')).toHaveAttribute('aria-selected','true')
 const located=recent(renamed)
 await expect(located).toBeVisible({timeout:15000})
 await expect(located.getByRole('checkbox')).toBeChecked()
 await expect(page.locator('.home')).toContainText('Tab Reveal Reports')
 await expect(recent(copyName)).toHaveCount(0)
 await expect(tabFor(name)).toBeVisible()
 await expect(tabFor(renamed)).toBeVisible()

 await f.files.trashFile(f.alice.token,word.file.fileId)
 await tabFor(name).click()
 await (await tabMenuItem(renamed,'打开所在文件夹')).click()
 await expect(page.locator('.web-notice')).toContainText('文件不存在或已移入回收站')
 await expect(tabFor(name)).toHaveAttribute('aria-selected','true')

})

test('pinned workspace tabs support copying, splitting and safe window moves',{skip:!built,timeout:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+1
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,rateLimit:{max:5000,windowMs:60000},localShellDirectory:officeBrowserAsset('local-shell'),
  nativePdfDirectory:officeBrowserAsset('pdf'),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300])
 const bytes=Buffer.from(await pdf.save())
 const names=['pinned.pdf','ordinary.pdf']
 const files=[]
 for(const name of names)files.push((await importFile(f,f.alice.token,bytes,name)).file)
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const tab=name=>page.getByRole('tab',{name,exact:true})
 const editor=name=>page.locator(`iframe[title="${name}"]`)
 await page.route('**/native-pdf/?fileId='+files[0].fileId+'*',route=>route.fulfill({
  status:503,contentType:'application/problem+json',body:JSON.stringify({type:'about:blank',title:'Service Unavailable',status:503}),
 }),{times:1})
 for(let i=0;i<files.length;i++){
  await page.evaluate(id=>{location.hash='#/file/'+id},files[i].fileId)
  if(i===0){
   const failure=page.getByRole('alert').filter({hasText:'Unable to open document'})
   await expect(failure).toContainText(names[i])
   await failure.getByRole('button',{name:'Try again'}).click()
  }
  await expect(editor(names[i]).contentFrame().locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 }
 async function chooseTabMenuItem(label){
  await tab(names[0]).click({button:'right'})
  await page.getByRole('menuitem',{name:label,exact:true}).click()
 }
 const dropOnEditor=(filename)=>editor(names[1]).contentFrame().locator('body').evaluate((body,{filename,bytes})=>{
  const transfer=new DataTransfer()
  transfer.items.add(new File([Uint8Array.from(bytes)],filename,{type:'application/octet-stream'}))
  body.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}))
  return !body.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}))
 },{filename,bytes:[...bytes]})
 const upload=page.getByRole('dialog',{name:'上传文件',exact:true})
 assert.equal(await dropOnEditor('ignored.bin'),true)
 await expect(upload).toHaveCount(0)
 assert.equal(await dropOnEditor('dragged.pdf'),true)
 await expect(upload).toContainText('dragged.pdf')
 assert.equal((await f.files.listFiles(f.alice.token)).files.some(file=>file.name==='dragged.pdf'),false)
 await upload.getByRole('button',{name:'取消',exact:true}).press('Enter')
 await expect(upload).toBeHidden()
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})
 const readClipboard=()=>page.evaluate(()=>navigator.clipboard.readText())
 const link=origin+'/#/file/'+files[0].fileId
 await chooseTabMenuItem('复制文件名')
 await expect.poll(readClipboard).toBe(names[0])
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await chooseTabMenuItem('复制工作区链接')
 await expect.poll(readClipboard).toBe(link)

 await tab('首页').click()
 await page.evaluate(()=>navigator.clipboard.writeText('before copying from home'))
 const recent=page.locator('.recent-row').filter({has:page.getByText(names[0],{exact:true})})
 await recent.locator('.more-btn').click()
 await page.getByRole('menuitem',{name:'Copy workspace link',exact:true}).click()
 await expect.poll(readClipboard).toBe(link)
 const copiedLink=await readClipboard()
 await expect(tab('首页')).toHaveAttribute('aria-selected','true')
 await tab(names[1]).click()
 await chooseTabMenuItem('并排查看')
 const left=page.locator('.workspace-document[data-workspace-pane="left"]')
 const right=page.locator('.workspace-document[data-workspace-pane="right"]')
 await expect(left.locator('iframe')).toHaveAttribute('title',names[1])
 await expect(right.locator('iframe')).toHaveAttribute('title',names[0])
 await expect(left).toBeVisible()
 await expect(right).toBeVisible()
 const [leftBounds,rightBounds]=await Promise.all([left.boundingBox(),right.boundingBox()])
 assert.ok(Math.abs(leftBounds.x+leftBounds.width-rightBounds.x)<=1)
 assert.ok(Math.abs(leftBounds.width-rightBounds.width)<=2)
 const separator=page.getByRole('separator',{name:'调整并排窗格宽度',exact:true})
 await expect(separator).toHaveAttribute('aria-valuenow','50')
 const beforeResize=await right.locator('iframe').elementHandle()
 const handle=await separator.boundingBox()
 const handleX=handle.x+handle.width/2, handleY=handle.y+handle.height/2
 await page.mouse.move(handleX,handleY)
 await page.mouse.down()
 await page.mouse.move(handleX+leftBounds.width*0.3,handleY,{steps:6})
 await page.mouse.up()
 await expect(separator).toHaveAttribute('aria-valuenow','65')
 assert.ok((await left.boundingBox()).width>leftBounds.width*1.2)
 assert.ok((await right.boundingBox()).width<rightBounds.width*0.8)
 await separator.press('ArrowLeft')
 await expect(separator).toHaveAttribute('aria-valuenow','60')
 await separator.press('Home')
 await expect(separator).toHaveAttribute('aria-valuenow','25')
 await separator.press('End')
 await expect(separator).toHaveAttribute('aria-valuenow','75')
 await separator.press('Enter')
 await expect(separator).toHaveAttribute('aria-valuenow','50')
 assert.equal(await beforeResize.evaluate(node=>node.isConnected),true)
 const rightPdf=editor(names[0]).contentFrame()
 const leftPdf=editor(names[1]).contentFrame()
 await rightPdf.getByRole('button',{name:'Pages',exact:true}).focus()
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')
 await page.keyboard.press('ControlOrMeta+p')
 const printDialog='.pdf-modal[role="dialog"][aria-label="Print"]'
 await expect(rightPdf.locator(printDialog)).toBeVisible()
 await expect(leftPdf.locator(printDialog)).toHaveCount(0)
 await rightPdf.locator(printDialog).getByRole('button',{name:'Cancel',exact:true}).click()
 await leftPdf.getByRole('button',{name:'Pages',exact:true}).click()
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await rightPdf.getByRole('button',{name:'Pages',exact:true}).click()
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')
 await chooseTabMenuItem('退出并排查看')
 await expect(right).toHaveCount(0)
 await expect(editor(names[1])).toHaveCount(1)
 await tab('首页').click()
 await chooseTabMenuItem('并排查看')
 const homePane=page.locator('.app-frame-content[data-workspace-pane="left"]')
 await expect(homePane).toBeVisible()
 await expect(right).toBeVisible()
 const homeWidth=(await homePane.boundingBox()).width
 await separator.press('ArrowRight')
 await expect(separator).toHaveAttribute('aria-valuenow','55')
 assert.ok((await homePane.boundingBox()).width>homeWidth)
 await chooseTabMenuItem('退出并排查看')
 await tab(names[1]).click()
 await chooseTabMenuItem('固定页签')
 await expect(tab(names[0])).toHaveAttribute('aria-description','Pinned')
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await tab('首页').click()
 await page.reload()
 await expect(tab('首页')).toHaveAttribute('aria-selected','true',{timeout:15000})
 const order=await page.getByRole('tablist').getByRole('tab').evaluateAll(tabs=>tabs.map(tab=>tab.getAttribute('aria-label')))
 assert.deepEqual(order,['首页',...names])
 await expect(tab(names[0])).toHaveAttribute('aria-description','Pinned')
 await expect(editor(names[0]).contentFrame().locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(editor(names[1])).toHaveCount(0)
 await chooseTabMenuItem('取消固定页签')
 await expect(tab(names[0])).not.toHaveAttribute('aria-description','Pinned')
 await expect(tab('首页')).toHaveAttribute('aria-selected','true')
 await page.reload()
 await expect(tab(names[0])).toBeVisible()
 await expect(page.locator('.workspace-document-frame')).toHaveCount(0)

 await tab(names[0]).click()
 const pdfEditor=editor(names[0]).contentFrame()
 await expect(pdfEditor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await pdfEditor.getByRole('button',{name:'Pages',exact:true}).click()
 await pdfEditor.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const closePrompt=page.waitForEvent('dialog',{timeout:15000})
 const keyboardClose=tab(names[0]).press('Delete')
 const closeDialog=await closePrompt
 assert.equal(closeDialog.message(),`Save changes to “${names[0]}” before closing? Cancel to keep this tab open.`)
 await closeDialog.dismiss()
 await keyboardClose
 await expect(tab(names[0])).toBeFocused()
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await tab(names[1]).click()
 const item=page.getByRole('menuitem',{name:'下载已保存文件',exact:true})
 await tab(names[0]).click({button:'right'})
 await expect(item).toBeVisible()
 const downloadPromise=page.waitForEvent('download')
 await item.click()
 const download=await downloadPromise
 assert.equal(download.suggestedFilename(),names[0])
 assert.deepEqual(await readFile(await download.path()),bytes)
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await tab(names[0]).click()
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await chooseTabMenuItem('并排查看')
 await expect(right.locator('iframe')).toHaveAttribute('title',names[0])
 await separator.press('ArrowLeft')
 await expect(separator).toHaveAttribute('aria-valuenow','45')
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await chooseTabMenuItem('退出并排查看')
 async function moveToWindow(){
  await tab(names[0]).click({button:'right'})
  await page.getByRole('menuitem',{name:'在新窗口打开',exact:true}).click()
 }
 await page.evaluate(()=>{
  const open=window.open
  window.open=()=>{window.open=open;return null}
 })
 await moveToWindow()
 await expect(page.locator('.web-notice')).toContainText('浏览器拦截了新窗口')
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')

 async function dragToWindow(returnToStrip=false){
  const bounds=await tab(names[0]).boundingBox()
  const x=bounds.x+bounds.width/2, y=bounds.y+bounds.height/2
  await page.mouse.move(x,y)
  await page.mouse.down()
  const pageCount=page.context().pages().length
  await page.mouse.move(x,y+88,{steps:5})
  await expect(tab(names[0])).toBeVisible()
  assert.equal(page.context().pages().length,pageCount)
  if(returnToStrip)await page.mouse.move(x,y,{steps:5})
  await page.mouse.up()
 }
 await dragToWindow(true)
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')
 await expect(pdfEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 async function answerMovePrompt(accept,moveDocument=moveToWindow){
  const popup=page.context().waitForEvent('page',{timeout:15000})
  const prompt=page.waitForEvent('dialog',{timeout:15000})
  const move=moveDocument()
  const dialog=await prompt
  assert.equal(dialog.message(),`Save changes to “${names[0]}” before closing? Cancel to keep this tab open.`)
  if(accept)await dialog.accept()
  else await dialog.dismiss()
  await move
  return popup
 }
 const cancelled=await answerMovePrompt(false)
 await expect.poll(()=>cancelled.isClosed()).toBe(true)
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')
 const revision=async()=>(await f.files.openFile(f.alice.token,files[0].fileId)).file.revision
 assert.equal(await revision(),files[0].revision)
 await chooseTabMenuItem('固定页签')
 const moved=await answerMovePrompt(true,dragToWindow)
 await expect(tab(names[0])).toHaveCount(0,{timeout:30000})
 await expect(tab(names[1])).toBeVisible()
 const movedTab=moved.getByRole('tab',{name:names[0],exact:true})
 await expect(movedTab).toHaveAttribute('aria-selected','true',{timeout:30000})
 await expect(movedTab).toHaveAttribute('aria-description','Pinned')
 await expect(moved.getByRole('tab',{name:names[1],exact:true})).toHaveCount(0)
 await expect(moved.frameLocator(`iframe[title="${names[0]}"]`).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await moved.evaluate(()=>window.opener),null)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,files[0].fileId,await revision()))
 assert.equal(saved.getPage(0).getRotation().angle,90)

 const recipient=await browser.newPage()
 await stubHomeHero(recipient)
 await recipient.goto(copiedLink)
 await expect(recipient.getByRole('heading',{name:'登录你的工作区',exact:true})).toBeVisible()
 await recipient.getByLabel('用户名',{exact:true}).fill('alice')
 await recipient.getByLabel('密码',{exact:true}).fill(password)
 await recipient.getByRole('button',{name:'登录',exact:true}).click()
 await expect(recipient.getByRole('tab',{name:names[0],exact:true})).toHaveAttribute('aria-selected','true',{timeout:30000})
 await expect(recipient.getByRole('tab',{name:names[1],exact:true})).toHaveCount(0)
 await expect(recipient.frameLocator(`iframe[title="${names[0]}"]`).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await recipient.close()
 const dockedEditor=moved.frameLocator(`iframe[title="${names[0]}"]`)
 await dockedEditor.getByRole('button',{name:'Pages',exact:true}).click()
 await dockedEditor.getByRole('button',{name:'Rotate right',exact:true}).click()
 await expect(dockedEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 async function confirmDock(accept){
  await movedTab.click({button:'right'})
  const action=moved.getByRole('menuitem',{name:'移回原工作区',exact:true})
  await expect(action).toBeVisible()
  const prompt=moved.waitForEvent('dialog',{timeout:15000})
  const click=action.click().catch(error=>{if(!moved.isClosed())throw error})
  const dialog=await prompt
  assert.equal(dialog.message(),`Save changes to “${names[0]}” before closing? Cancel to keep this tab open.`)
  if(accept)await dialog.accept()
  else await dialog.dismiss()
  await click
 }
 await confirmDock(false)
 await expect(dockedEditor.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await expect(tab(names[0])).toHaveCount(0)
 const docked=moved.waitForEvent('close',{timeout:30000})
 await confirmDock(true)
 await docked
 await expect(tab(names[0])).toHaveAttribute('aria-selected','true')
 await expect(tab(names[0])).toHaveAttribute('aria-description','Pinned')
 await expect(editor(names[0]).contentFrame().locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const returned=await PDFDocument.load(await f.files.readFile(f.alice.token,files[0].fileId,await revision()))
 assert.equal(returned.getPage(0).getRotation().angle,180)
 await tab(names[1]).click()
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 assert.equal(await dropOnEditor('dragged.pdf'),true)
 await upload.getByRole('button',{name:/^开始上传/}).click()
 await expect(upload).toContainText('已上传并打开',{timeout:15000})
 await upload.getByRole('button',{name:'完成',exact:true}).press('Enter')
 await expect(tab('dragged.pdf')).toHaveAttribute('aria-selected','true')
 await expect(editor('dragged.pdf').contentFrame().locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const imported=(await f.files.listFiles(f.alice.token)).files.find(file=>file.name==='dragged.pdf')
 assert.ok(imported)
 assert.deepEqual(await f.files.readFile(f.alice.token,imported.id,imported.revision),bytes)
})

test('workspace opens recent documents and restores the resized split on refresh',{skip:!built,timeout:90000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+2
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',showAssistant:false})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),
  nativePdfDirectory:officeBrowserAsset('pdf'),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300])
 const bytes=Buffer.from(await pdf.save())
 const older=await importFile(f,f.alice.token,bytes,'older.pdf')
 const newer=await importFile(f,f.alice.token,bytes,'newer.pdf')
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext()
 const page=await context.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 for(const file of [older,newer]){
  await page.evaluate(id=>{location.hash='#/file/'+id},file.file.fileId)
  const editor=page.frameLocator(`iframe[data-document-id="${file.file.fileId}"]`)
  await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 }
 const newerEditor=page.frameLocator('iframe[title="newer.pdf"]')
 await newerEditor.getByRole('button',{name:'Pages',exact:true}).focus()
 await page.keyboard.press('ControlOrMeta+o')
 const open=page.getByRole('dialog',{name:'上传文件',exact:true})
 await open.getByRole('button',{name:'最近打开',exact:true}).click()
 const entries=open.getByRole('list',{name:'最近文件',exact:true}).getByRole('button')
 await expect(entries).toHaveCount(2)
 await expect(entries.nth(0)).toContainText('newer.pdf')
 await expect(entries.nth(1)).toContainText('older.pdf')
 await entries.nth(1).click()
 await expect(open).toBeHidden()
 await expect(page.getByRole('tab',{name:'older.pdf',exact:true})).toHaveAttribute('aria-selected','true')
 const next=page.getByRole('tab',{name:'newer.pdf',exact:true})
 await expect(next).toHaveAttribute('aria-selected','false')
 const selected=page.getByRole('tab',{name:'older.pdf',exact:true})
 await next.click({button:'right'})
 await page.getByRole('menuitem',{name:'并排查看',exact:true}).click()
 const separator=page.getByRole('separator',{name:'调整并排窗格宽度',exact:true})
 await separator.press('ArrowRight')
 await expect(separator).toHaveAttribute('aria-valuenow','55')
 const originalEditor=await page.locator('iframe[title="older.pdf"]').elementHandle()
 await next.click({button:'right'})
 await page.getByRole('menuitem',{name:'交换左右窗格',exact:true}).click()
 await expect(page.locator('.workspace-document[data-workspace-pane="right"] iframe')).toHaveAttribute('title','older.pdf')
 assert.equal(await originalEditor.evaluate(node=>node.isConnected),true)
 await expect(selected).toHaveAttribute('aria-selected','true')
 await page.reload()
 await expect(separator).toHaveAttribute('aria-valuenow','55',{timeout:15000})
 const left=page.locator('.workspace-document[data-workspace-pane="left"]')
 const right=page.locator('.workspace-document[data-workspace-pane="right"]')
 await expect(left.locator('iframe')).toHaveAttribute('title','newer.pdf')
 await expect(right.locator('iframe')).toHaveAttribute('title','older.pdf')
 await expect(left.frameLocator('iframe').locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(right.frameLocator('iframe').locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(selected).toHaveAttribute('aria-selected','true')
 await selected.press('Delete')
 await expect(separator).toHaveCount(0)
 await expect(selected).toHaveCount(0)
 await expect(next).toHaveAttribute('aria-selected','true')
 await expect(next).toBeFocused()

 const home=page.getByRole('tab',{name:'首页',exact:true})
 await home.click()
 await accountAction(page,'个人设置')
 const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
 await settingsTab(settings,'通用偏好')
 const restoreDocuments=settings.getByRole('switch',{name:'重新打开上次的文档',exact:true})
 await expect(restoreDocuments).toBeChecked()
 await restoreDocuments.uncheck()
 await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
 await expect(settings).toContainText('个人偏好已保存')
 assert.equal((await f.preferences.get(f.alice.token)).restoreSession,false)
 assert.equal((await f.preferences.get(f.bob.token)).restoreSession,true)
 await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
 await page.reload()
 await expect(home).toHaveAttribute('aria-selected','true')
 await expect(next).toHaveCount(0)
 await expect(separator).toHaveCount(0)
 await page.evaluate(id=>{location.hash='#/file/'+id},older.file.fileId)
 await expect(selected).toHaveAttribute('aria-selected','true')
 await expect(page.frameLocator('iframe[title="older.pdf"]').locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(next).toHaveCount(0)

 await home.click()
 await accountAction(page,'个人设置')
 await settingsTab(settings,'通用偏好')
 await expect(restoreDocuments).not.toBeChecked()
 await restoreDocuments.check()
 await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
 await expect(settings).toContainText('个人偏好已保存')
 await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
 await page.reload()
 await expect(home).toHaveAttribute('aria-selected','true')
 await expect(selected).toBeVisible()
 await expect(next).toHaveCount(0)

 await selected.click({button:'right'})
 await page.getByRole('menuitem',{name:'并排查看',exact:true}).click()
 await separator.press('ArrowRight')
 await expect(separator).toHaveAttribute('aria-valuenow','55')
 await home.click({button:'right'})
 await page.getByRole('menuitem',{name:'交换左右窗格',exact:true}).click()
 await expect(page.locator('.app-frame-content[data-workspace-pane="right"]')).toBeVisible()
 const closed=page.waitForEvent('close')
 await page.close({runBeforeUnload:true})
 await closed
 const reopened=await context.newPage()
 await stubHomeHero(reopened)
 await reopened.goto(origin)
 await expect(reopened.getByRole('tab',{name:'首页',exact:true})).toHaveAttribute('aria-selected','true')
 await expect(reopened.getByRole('separator',{name:'调整并排窗格宽度',exact:true})).toHaveAttribute('aria-valuenow','55')
 await expect(reopened.locator('.app-frame-content[data-workspace-pane="right"]')).toBeVisible()
 await expect(reopened.locator('.workspace-document[data-workspace-pane="left"] iframe')).toHaveAttribute('title','older.pdf')
 await expect(reopened.frameLocator('iframe[title="older.pdf"]').locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})

 const oldWorkspace=await context.newPage()
 await stubHomeHero(oldWorkspace)
 await oldWorkspace.goto(origin)
 await expect(oldWorkspace.getByRole('tab',{name:'older.pdf',exact:true})).toBeVisible()

 await accountAction(reopened,'个人设置')
 const reopenedSettings=reopened.getByRole('dialog',{name:'个人设置',exact:true})
 await settingsTab(reopenedSettings,'通用偏好')
 await reopenedSettings.getByRole('switch',{name:'重新打开上次的文档',exact:true}).uncheck()
 await reopenedSettings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
 await expect(reopenedSettings).toContainText('个人偏好已保存')
 const oldClosed=oldWorkspace.waitForEvent('close')
 await oldWorkspace.close({runBeforeUnload:true})
 await oldClosed
 assert.equal(await reopened.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('dyoffice:workspace:last:v1:')).length),0)
 await reopened.close()
 const optedOut=await context.newPage()
 await stubHomeHero(optedOut)
 await optedOut.goto(origin)
 await expect(optedOut.getByRole('tab',{name:'首页',exact:true})).toHaveAttribute('aria-selected','true')
 await expect(optedOut.getByRole('tab',{name:'older.pdf',exact:true})).toHaveCount(0)
})

test('idle workspace tabs release clean editors and wake on selection',{skip:!built,timeout:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+3
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,rateLimit:{max:5000,windowMs:60000},
  localShellDirectory:officeBrowserAsset('local-shell'),nativePdfDirectory:officeBrowserAsset('pdf'),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const pdf=await PDFDocument.create()
 pdf.addPage([240,300])
 const bytes=Buffer.from(await pdf.save())
 const names=['dirty.pdf','sleep.pdf','pinned.pdf','left.pdf','right.pdf']
 const files=[]
 for(const name of names)files.push((await importFile(f,f.alice.token,bytes,name)).file)
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>Object.defineProperty(navigator,'deviceMemory',{value:8}))
 await page.clock.install()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const tab=name=>page.getByRole('tab',{name,exact:true})
 const iframe=name=>page.locator(`iframe[title="${name}"]`)
 const editor=name=>iframe(name).contentFrame()
 async function setSleeping(enabled){
  await tab('首页').click()
  await accountAction(page,'个人设置')
  const settings=page.getByRole('dialog',{name:'个人设置',exact:true})
  await settingsTab(settings,'通用偏好')
  const sleep=settings.getByRole('switch',{name:'休眠不活跃的标签页',exact:true})
  await expect(sleep).toBeChecked({checked:!enabled})
  await sleep.setChecked(enabled)
  await settings.getByRole('button',{name:'保存个人偏好',exact:true}).click()
  await expect(settings).toContainText('个人偏好已保存')
  assert.equal((await f.preferences.get(f.alice.token)).sleepInactiveTabs,enabled)
  assert.equal((await f.preferences.get(f.bob.token)).sleepInactiveTabs,true)
  await settings.getByRole('button',{name:'关闭个人设置',exact:true}).click()
 }
 const print=editor(names[1]).getByRole('dialog',{name:'Print',exact:true})
 await setSleeping(false)
 for(const [index,file] of files.entries()){
  await page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
  await expect(editor(names[index]).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  if(index===1){
   await editor(names[1]).getByRole('button',{name:'Pages',exact:true}).focus()
   await page.keyboard.press('ControlOrMeta+p')
   await print.getByRole('combobox').selectOption('even')
  }
  if(index===0){
   await editor(names[0]).getByRole('button',{name:'Pages',exact:true}).click()
   await editor(names[0]).getByRole('button',{name:'Rotate right',exact:true}).click()
   await expect(editor(names[0]).locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
  }
 }
 await tab(names[2]).click({button:'right'})
 await page.getByRole('menuitem',{name:'固定页签',exact:true}).click()
 await page.clock.fastForward(11*60_000)
 await expect(iframe(names[1])).toHaveCount(1)
 async function showSplit(){
  await tab(names[4]).click()
  await tab(names[3]).click({button:'right'})
  await page.getByRole('menuitem',{name:'并排查看',exact:true}).click()
 }
 await setSleeping(true)
 await showSplit()
 const order=await page.getByRole('tab').allTextContents()
 await page.clock.fastForward(61_000)
 await tab(names[1]).click()
 await expect(print.getByRole('combobox')).toHaveValue('even')
 await print.getByRole('button',{name:'Cancel',exact:true}).click()
 await showSplit()
 await page.clock.fastForward(11*60_000)
 await expect(tab(names[1])).toHaveClass(/tab-dormant/)
 await expect(iframe(names[1])).toHaveCount(0)
 assert.deepEqual(await page.getByRole('tab').allTextContents(),order)
 for(const index of [0,2,3,4])await expect(iframe(names[index])).toHaveCount(1)
 await expect(editor(names[0]).locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 await tab(names[1]).click()
 await expect(tab(names[1])).toHaveAttribute('aria-selected','true')
 await expect(tab(names[1])).not.toHaveClass(/tab-dormant/)
 await expect(editor(names[1]).locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
})

test('Home organizes starred files into persistent named groups',{skip:!built,timeout:90000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+4
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',showAssistant:false})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const workspace=createWorkspaceService(f.transactions)
 const bytes=await docxBytes()
 for(const name of ['client-notes.docx','client-plan.docx']){
  const file=(await importFile(f,f.alice.token,bytes,name)).file
  await workspace.setStar(f.alice.token,file.fileId,{starred:true})
 }
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 const starred=page.locator('.nav-item').filter({has:page.getByText('Starred',{exact:true})})
 await starred.click()
 const notes=page.locator('.recent-row').filter({has:page.getByText('client-notes.docx',{exact:true})})
 const plan=page.locator('.recent-row').filter({has:page.getByText('client-plan.docx',{exact:true})})
 const pills=page.getByRole('tablist',{name:'Filter by group'})
 const group=pills.getByRole('button',{name:'Client A',exact:true})
 async function groupPicker(row){
  await row.locator('.more-btn').click()
  await page.getByRole('menuitem',{name:'Move to group…',exact:true}).click()
  return page.getByRole('dialog',{name:'Move to group',exact:true})
 }
 let picker=await groupPicker(notes)
 await picker.getByPlaceholder('Group name').fill('Client A')
 await picker.getByRole('button',{name:'New group',exact:true}).click()
 await expect(group).toBeVisible()
 await group.click()
 await expect(notes).toBeVisible()
 await expect(plan).toHaveCount(0)
 await pills.getByRole('button',{name:'All',exact:true}).click()
 picker=await groupPicker(plan)
 await picker.getByRole('button',{name:'Client A',exact:true}).click()
 await expect(picker).toHaveCount(0)
 await page.reload()
 await starred.click()
 await group.click()
 await expect(notes).toBeVisible()
 await expect(plan).toBeVisible()
 for(const row of [notes,plan]){
  picker=await groupPicker(row)
  await picker.getByRole('button',{name:'Remove from group',exact:true}).click()
  await expect(picker).toHaveCount(0)
 }
 await expect(group).toHaveCount(0)
 await expect(notes).toBeVisible()
 await expect(plan).toBeVisible()
})

test('PPTX presenter opens a private synced audience window',{skip:!built,timeout:90000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+5
 const origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,rateLimit:{max:5000,windowMs:60000},
  localShellDirectory:officeBrowserAsset('local-shell'),nativeSlidesDirectory:officeBrowserAsset('slides'),
  slidesHost:{openSession:input=>openIsolatedPptxSession(input,{timeoutMs:60000,unsafeTestOnly:true})},
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 const notes=['Ask for feedback before advancing.','Remind the team about the internal review.']
 for(const [index,note] of notes.entries()){
  const slide=deck.addSlide()
  slide.addText('Slide '+(index+1),{x:1,y:1,w:5,h:1})
  slide.addNotes(note)
 }
 const bytes=await deck.write({outputType:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'presenter.pptx')
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1050}})
 await page.addInitScript(()=>Object.defineProperty(navigator,'platform',{value:'MacIntel'}))
 await stubHomeHero(page)
 await page.goto(origin+'/#/file/'+file.fileId)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 const editor=page.frameLocator('iframe[title="presenter.pptx"]')
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const canSleep=()=>editor.locator('html').evaluate(()=>window.dyofficeEditorCanSleep())
 const viewerFullscreen=()=>editor.locator('html').evaluate(()=>document.fullscreenElement===document.documentElement)
 const shellFullscreen=()=>page.evaluate(()=>document.fullscreenElement?.getAttribute('title')==='presenter.pptx')
 const begin=editor.getByRole('button',{name:'From Beginning',exact:true})
 const slideshow=editor.locator('.slideshow')
 await editor.getByRole('button',{name:'Slide Show',exact:true}).click()
 await begin.click()
 await expect.poll(viewerFullscreen).toBe(true)
 await expect.poll(shellFullscreen).toBe(true)
 await expect(slideshow.locator('canvas').first()).toBeVisible()
 await page.evaluate(()=>document.exitFullscreen())
 await expect(slideshow).toHaveCount(0)
 await expect.poll(shellFullscreen).toBe(false)
 // Browser/parent permission denial leaves an in-frame presentation, with normal exit.
 await editor.locator('html').evaluate(root=>{
  Object.defineProperty(root,'requestFullscreen',{configurable:true,value:()=>Promise.reject(new DOMException('Denied','NotAllowedError'))})
 })
 await begin.click()
 await expect(slideshow.locator('canvas').first()).toBeVisible()
 assert.equal(await viewerFullscreen(),false)
 assert.equal(await canSleep(),false)
 await slideshow.press('Escape')
 await expect(slideshow).toHaveCount(0)
 await editor.locator('html').evaluate(root=>Reflect.deleteProperty(root,'requestFullscreen'))
 await editor.getByRole('button',{name:'Design',exact:true}).click()
 await editor.getByRole('button',{name:'Slide Size',exact:true}).click()
 await editor.getByRole('button',{name:'Standard (4:3)',exact:true}).click()
 await expect.poll(()=>editor.locator('html').evaluate(()=>window.slidesApi.getSlideSize())).toEqual({cx:9144000,cy:6858000})
 await editor.getByRole('button',{name:'Slide Show',exact:true}).click()
 await editor.getByRole('button',{name:'Presenter View',exact:true}).click()
 const presenter=editor.locator('.presenter')
 const opener=presenter.getByRole('button',{name:'Open Audience Window',exact:true})
 await expect(opener).toBeVisible()
 await expect.poll(viewerFullscreen).toBe(true)
 const hasInk=(view,x,y)=>view.locator('.ink-layer canvas').evaluate((canvas,[x,y])=>{
  const pixels=canvas.getContext('2d').getImageData(Math.round(x*canvas.width)-2,Math.round(y*canvas.height)-2,5,5).data
  return pixels.some((channel,index)=>index%4===3&&channel>0)
 },[x,y])
 const openAudience=async()=>{
  const popup=page.context().waitForEvent('page')
  await opener.click()
  return popup
 }
 const stage=presenter.locator('.pv-stagebox')
 const drawStroke=async()=>{
  const bounds=await stage.boundingBox()
  assert.ok(bounds)
  await page.mouse.move(bounds.x+bounds.width/4,bounds.y+bounds.height/4)
  await page.mouse.down()
  await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2,{steps:5})
  await page.mouse.up()
 }
 await presenter.getByRole('button',{name:/^Pen/}).click()
 await expect(stage).toBeVisible()
 await drawStroke()
 await expect.poll(()=>hasInk(presenter,0.375,0.375)).toBe(true)
 let audience=await openAudience()
 const checkNotes=async index=>{
  await expect(presenter.locator('.pv-notes')).toContainText(notes[index])
  for(const note of notes)await expect(audience.locator('body')).not.toContainText(note)
 }
 await checkNotes(0)
 await expect.poll(()=>hasInk(audience,0.375,0.375)).toBe(true)
 await expect(audience.locator('.ss-stagebox canvas').first()).toBeVisible({timeout:30000})
 assert.equal(await canSleep(),false)
 const size=await audience.locator('.ss-stagebox').boundingBox()
 assert.ok(size&&Math.abs(size.width/size.height-4/3)<0.02)
 assert.equal(await audience.evaluate(()=>window.opener),null)
 assert.equal(new URL(audience.url()).protocol,'about:')
 await audience.getByRole('button',{name:'Enter Full Screen',exact:true}).click()
 await expect.poll(()=>audience.evaluate(()=>document.fullscreenElement===document.documentElement)).toBe(true)
 await audience.evaluate(()=>document.exitFullscreen())
 await presenter.press('b')
 await expect(audience.locator('.ss-black')).toBeVisible()
 await presenter.press('b')
 await expect(audience.locator('.ss-black')).toHaveCount(0)
 await audience.keyboard.press('ArrowRight')
 await expect(presenter.locator('.pv-nav-label')).toHaveText('Slide 2 of 2')
 await checkNotes(1)
 await expect.poll(()=>hasInk(audience,0.375,0.375)).toBe(false)
 await drawStroke()
 await expect.poll(()=>hasInk(audience,0.375,0.375)).toBe(true)
 await audience.close()
 await expect(presenter).toBeVisible()
 assert.equal(await canSleep(),false)
 const bounds=await stage.boundingBox()
 assert.ok(bounds)
 await page.mouse.click(bounds.x+bounds.width*0.75,bounds.y+bounds.height*0.25)
 await expect.poll(()=>hasInk(presenter,0.75,0.25)).toBe(true)
 audience=await openAudience()
 await checkNotes(1)
 await expect.poll(()=>hasInk(audience,0.375,0.375)).toBe(true)
 await expect.poll(()=>hasInk(audience,0.75,0.25)).toBe(true)
 await presenter.getByRole('button',{name:'Erase all ink on this slide'}).click()
 await expect.poll(()=>hasInk(audience,0.375,0.375)).toBe(false)
 await expect.poll(()=>hasInk(audience,0.75,0.25)).toBe(false)
 await presenter.getByRole('button',{name:/^Laser pointer/}).click()
 await stage.hover({position:{x:bounds.width/2,y:bounds.height/2}})
 await expect(audience.locator('.ink-laser')).toBeVisible()
 await opener.hover()
 await expect(audience.locator('.ink-laser')).toHaveCount(0)
 const closed=audience.waitForEvent('close')
 // Keydown closes the popup before Playwright can dispatch keyup.
 await Promise.all([closed,audience.keyboard.press('Escape',{delay:250}).catch(error=>{
  if(!audience.isClosed()||!(error instanceof Error)||!error.message.includes('Target page, context or browser has been closed'))throw error
 })])
 await expect(presenter).toHaveCount(0)
 await expect.poll(shellFullscreen).toBe(false)
 assert.equal(await canSleep(),true)
 await editor.getByRole('button',{name:'Presenter View',exact:true}).click()
 await expect.poll(viewerFullscreen).toBe(true)
 await presenter.getByRole('button',{name:/Use Slide Show$/}).click()
 await expect(presenter).toHaveCount(0)
 await expect(slideshow.locator('canvas').first()).toBeVisible()
 await expect.poll(shellFullscreen).toBe(true)
 await page.evaluate(()=>document.exitFullscreen())
 await expect(slideshow).toHaveCount(0)
 await expect(page.getByRole('tab',{name:'presenter.pptx',exact:true})).toHaveAttribute('aria-selected','true')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

const sheetsBuilt = built || Boolean(process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY && process.env.DYOFFICE_TEST_SHEETS_DIST)
const filterReaders = process.env.DYOFFICE_TEST_HOST_MANIFEST ? ['node','rust'] : ['node']
for (const reader of filterReaders) test(`streamed Sheets preserves saved mixed date filter visibility through edit and reopen (${reader})`,{skip:!sheetsBuilt,timeout:120000},async t=>{
 const port=Number(process.env.DYOFFICE_TEST_WORKSPACE_PRINT_PORT??4479)+23
 const origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const manifest=reader==='rust'?JSON.parse(await readFile(process.env.DYOFFICE_TEST_HOST_MANIFEST,'utf8')):null
 const engine=manifest?{DYOFFICE_NATIVE_BINARY:manifest.nativeBinary,DYOFFICE_NATIVE_SHA256:manifest.nativeSha256}
  :{DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs')}
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  ...engine,DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets'),
 },{enabled:true})
 f.cleanup.unshift(()=>sheets.close())
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
  origin,csrfKey:f.csrfKey,objectStore:f.objects,localShellDirectory:officeBrowserAsset('local-shell'),...sheets})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 const part='xl/worksheets/sheet1.xml'
 const filter='<autoFilter xmlns:ext="urn:fixture-extension" ext:ref="C1:C5" ref="A1:B5"><filterColumn ext:colId="7" colId="0"><filters blank="1"><filter val="Open &amp; ready"/><dateGroupItem year="2026" month="2" dateTimeGrouping="month"/></filters></filterColumn></autoFilter>'
 const text=(cell,value)=>'<c r="'+cell+'" t="inlineStr"><is><t>'+value+'</t></is></c>'
 const rows='<row r="1">'+text('A1','Value')+text('B1','ID')+'</row>'+
  '<row r="2"><c r="A2" s="1"><v>46068</v></c>'+text('B2','date')+'</row>'+
  '<row r="3">'+text('A3','Open &amp; ready')+text('B3','literal')+'</row>'+
  '<row r="4">'+text('B4','blank')+'</row>'+
  '<row r="5" hidden="1">'+text('A5','Closed')+text('B5','excluded')+'</row>'+
  '<row r="20000">'+text('ZZ20000','force-streamed')+'</row>'
 const xml=await zip.file(part).async('string')
 zip.file(part,xml.replace('<dimension ref="A1:F3"/>','<dimension ref="A1:ZZ20000"/>')
  .replace(/<sheetData>[\s\S]*?<\/sheetData>/,'<sheetData>'+rows+'</sheetData>'+filter))
 const original=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,original,'mixed-date.xlsx')
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await page.addInitScript(()=>{
  window.__genofficeDebugHooks=true
  // Capture the first ready signal. A later Playwright poll can miss an early
  // announcement if the filter UI finishes registering in between.
  const observer=new MutationObserver(()=>{
   if(document.documentElement.dataset.documentLoading!=='ready')return
   observer.disconnect()
   const api=window.__genofficeDebug?.univerAPI
   window.__renderedAtReady=!!api&&api.getCurrentLifecycleStage()>=api.Enum.LifecycleStages.Rendered
  })
  observer.observe(document,{subtree:true,attributeFilter:['data-document-loading']})
 })
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 const open=()=>page.evaluate(id=>{location.hash='#/file/'+id},file.fileId)
 await open()
 const editor=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`),html=editor.locator('html')
 const expectReady=async()=>{
  await expect(html).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  assert.equal(await html.evaluate(()=>window.__renderedAtReady),true,'the filter UI must be rendered at first ready')
 }
 await expectReady()
 const visible=()=>html.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return sheet&&[1,2,3,4].filter(row=>sheet.getSheet().getRowVisible(row)).map(row=>sheet.getRange(row,1,1,1).getValue())
 })
 await expect.poll(visible).toEqual(['date','literal','blank'])
 assert.equal(await html.evaluate(async()=>{
  const api=window.__genofficeDebug.univerAPI
  const workbook=api.getActiveWorkbook()
  const sheet=workbook.getActiveSheet()
  sheet.getRange('A1:B5').activate()
  return api.executeCommand('sheet.command.smart-toggle-filter',{unitId:sheet.getSheet().getUnitId(),subUnitId:sheet.getSheetId()})
 }),false)
 assert.equal(await html.evaluate(()=>{
  const api=window.__genofficeDebug.univerAPI,sheet=api.getActiveWorkbook().getActiveSheet()
  return api.executeCommand('sheet.operation.open-filter-panel',{unitId:sheet.getSheet().getUnitId(),subUnitId:sheet.getSheetId(),col:0})
 }),false)
 await expect(editor.locator('.workbook-status')).toContainText('Excel date filter is preserved')
 assert.deepEqual(await visible(),['date','literal','blank'])
 await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('C2').setValue(51))
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const tab=page.getByRole('tab',{name:'mixed-date.xlsx',exact:true})
 await tab.focus()
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await head()))
 const savedXml=await saved.file(part).async('string')
 assert.ok(savedXml.includes(filter))
 assert.match(savedXml,/<row\b[^>]*\br="5"[^>]*\bhidden="1"/)
 assert.match(savedXml,/<c\b[^>]*\br="C2"[^>]*>\s*<v>51<\/v>/)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 await page.reload()
 await expectReady()
 await expect.poll(visible).toEqual(['date','literal','blank'])
 assert.equal(await html.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('C2').getValue()),51)
})
