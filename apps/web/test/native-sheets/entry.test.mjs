import {sandboxFixture} from '../helpers/native-sandbox.mjs'
import {sheetsGateway} from '../helpers/sheets-gateway.mjs'
import {createXlsxNativeWorker} from '../../worker/src/native/xlsx.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:https'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import JSZip from 'jszip'
import {PNG} from 'pngjs'
import officeCrypto from 'officecrypto-tool'
import { fileFixture, docxBytes, importFile } from '../helpers/files.mjs'
import { macroWorkbook, vbaFixture } from '../helpers/xlsm.mjs'
import { password } from '../helpers/identity.mjs'
import {buildSheetsGateway} from '../../server/sheets/build.mjs'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import {sheetsSaveRequest} from '../helpers/sheets-request.mjs'

const sheetsDirectory = process.env.DYOFFICE_TEST_SHEETS_DIRECTORY ?? fileURLToPath(new URL('../../dist-sheets/',import.meta.url))
const workspaceDirectory = process.env.DYOFFICE_TEST_WORKSPACE_DIRECTORY ?? fileURLToPath(new URL('../../dist-local-shell/',import.meta.url))
async function fixture(t,{nodeEngine=false,sheetsQueryFetcher,workspaceShell=false}={}) {
  const directory = await mkdtemp(join(tmpdir(),'dyoffice-native-sheets-'))
  let f, browser, server
  t.after(async () => {
    await browser?.close()
    await f?.app.close()
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await rm(directory,{ recursive: true,force: true })
  })
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost'],{ stdio: 'pipe' })
  server = createServer({ key: await readFile(join(directory,'key.pem')),cert: await readFile(join(directory,'cert.pem')) },(req,res) => f.app.routing(req,res))
  server.on('upgrade',(req,socket,head)=>f.app.server.emit('upgrade',req,socket,head))
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  const origin = `https://127.0.0.1:${server.address().port}`
  let engine,planWorkbookSave,readWorkbookPackage
  if(nodeEngine){
    await buildSheetsGateway(join(directory,'gateway.mjs'))
    const runtime=await configuredSheetsRuntime({
      DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:randomUUID(),
      DYOFFICE_XLSX_NODE_ENGINE:join(directory,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(directory,'gateway-process.mjs'),
    },{enabled:true})
    t.after(()=>runtime.close())
    ;({sheetsNative:engine,sheetsPlanner:planWorkbookSave,sheetsPackageReader:readWorkbookPackage}=runtime)
  }else{
    ;({planWorkbookSave,readWorkbookPackage}=await sheetsGateway(t))
    engine=createXlsxNativeWorker(await sandboxFixture('native'))
  }
  const native=Object.fromEntries(Object.entries(engine).map(([name,operation])=>[name,async(...args)=>{try{return await operation(...args)}catch(error){t.diagnostic('Native '+name+' failed: '+String(error?.code ?? error?.message ?? error));throw error}}]))
  const planner=async(...args)=>{try{return await planWorkbookSave(...args)}catch(error){t.diagnostic('Workbook planner failed: '+String(error?.message ?? error));throw error}}
  f = await fileFixture(t,{ origin,nativeSheetsDirectory: sheetsDirectory,sheetsNative:native,sheetsPlanner:planner,sheetsPackageReader:readWorkbookPackage,sheetsQueryFetcher,...(workspaceShell?{localShellDirectory:workspaceDirectory}:{}) })
  await f.preferences.update(f.alice.token,{ language: 'en',autoSave: false,showAssistant: false })
  const original = await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)), opened = await importFile(f,f.alice.token,original,'acceptance.xlsx')
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ ignoreHTTPSErrors: true,viewport: { width: 1440,height: 1100 } }), page = await context.newPage()
  const errors=[]
  const recordError=message=>errors.push(message.replace(/([?&]ticket=)[^&\s'"<>]+/g,'$1[redacted]').slice(0,1000))
  page.on('pageerror',error=>recordError(error.message))
  page.on('console',message=>{if(message.type()==='error')recordError(message.text())})
  page.on('response',response=>{if(response.status()>=400)errors.push(response.status()+' '+new URL(response.url()).pathname)})
  t.after(()=>{if(errors.length)console.error('Browser diagnostics:',errors)})
  await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
  await page.goto(origin + '/')
  const status = await page.evaluate(async password => {
    const challenge = await (await fetch('/api/v1/auth/csrf')).json()
    return (await fetch('/api/v1/auth/login',{ method: 'POST',headers: { 'content-type': 'application/json','x-csrf-token': challenge.csrfToken },body: JSON.stringify({ username: 'alice',password }) })).status
  },password)
  assert.equal(status,200)
  errors.length=0
  return { ...f, original, opened, browser, context, page, origin, errors, planner, native }
}

test('native Sheets keeps the AutoSave override with its original workbook and account',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page,context}=f
 const first=f.opened.file
 const second=(await importFile(f,f.alice.token,f.original,'Second workbook.xlsx')).file
 await f.preferences.update(f.bob.token,{language:'en',autoSave:false,showAssistant:false})
 const other=(await importFile(f,f.bob.token,f.original,'Other account.xlsx')).file
 const toggle=page.locator('.autosave-toggle input')
 const open=async file=>{
  await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  await expect.poll(()=>page.evaluate(()=>!!window.__genofficeDebug?.univerAPI.getActiveWorkbook()),{timeout:30000}).toBe(true)
  await expect(toggle).toBeAttached()
 }
 await open(first)
 await expect(toggle).not.toBeChecked()
 await page.locator('.autosave-toggle').click()
 await expect(toggle).toBeChecked()
 await open(second)
 await expect(toggle).not.toBeChecked()
 await open(first)
 await expect(toggle).toBeChecked()

 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(31))
 await page.evaluate(()=>window.dispatchEvent(new Event('blur')))
 const revision=async()=> (await f.files.openFile(f.alice.token,first.fileId)).file.revision
 await expect.poll(revision,{timeout:15000}).not.toBe(first.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,first.fileId,await revision()))
 assert.match(await saved.file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*r="A2"[^>]*>\s*<v>31<\/v>/)
 await expect(page.locator('.qa-btn').first()).toBeDisabled()
 const csrf=async()=> (await(await context.request.get(f.origin+'/api/v1/auth/csrf')).json()).csrfToken
 assert.equal((await context.request.post(f.origin+'/api/v1/auth/logout',{headers:{origin:f.origin,'x-csrf-token':await csrf()}})).status(),204)
 assert.equal((await context.request.post(f.origin+'/api/v1/auth/login',{headers:{origin:f.origin,'x-csrf-token':await csrf()},data:{username:'bob',password}})).status(),200)
 await open(other)
 await expect(toggle).not.toBeChecked()
})

test('native Sheets copies rich multiline cells and pastes the external text selected in Paste Special',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page,context}=f
 const archive=await JSZip.loadAsync(f.original)
 archive.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/></rPr><t>项目</t></r><r><t xml:space="preserve">"甲"&#9;明细&#10;次行&#10;</t></r></is></c><c r="B1" t="inlineStr"><is><t>neighbor</t></is></c></row><row r="2"><c r="B2"><v>42</v></c></row></sheetData></worksheet>')
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Clipboard.xlsx')
 await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:f.origin})
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 const select=address=>page.evaluate(address=>{
  const book=window.__genofficeDebug.univerAPI.getActiveWorkbook()
  book.setActiveRange(book.getActiveSheet().getRange(address))
 },address)
 await select('A1:B2')
 await page.getByRole('button',{name:/^Copy (?:⌘|Ctrl)/}).click()
 await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toContain('neighbor')
 const copied=await page.evaluate(async()=>{
  const [item]=await navigator.clipboard.read()
  return {text:await (await item.getType('text/plain')).text(),types:item.types}
 })
 assert.ok(copied.types.includes('text/html'))
 assert.equal(copied.text,'"项目""甲""\t明细\n次行\n"\tneighbor\n\t42')
 const writeText=text=>page.evaluate(text=>navigator.clipboard.writeText(text),text)
 const dialog=page.getByRole('dialog',{name:'Paste Special',exact:true})
 const openValues=async address=>{
  await select(address)
  await page.keyboard.press('Control+Alt+v')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button',{name:'Paste Link'})).toBeDisabled()
  await dialog.getByRole('radio',{name:'Values',exact:true}).check()
 }
 const read=address=>page.evaluate(address=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange(address).getValues(),address)
 await writeText(copied.text.replace('neighbor','external neighbor'))
 await page.evaluate(()=>{
  const read=navigator.clipboard.read.bind(navigator.clipboard)
  Object.defineProperty(navigator.clipboard,'read',{configurable:true,value:async()=>{
   const [item]=await read()
   return [new ClipboardItem({'image/png':new Blob([],{type:'image/png'})}),{
    types:['text/html','text/plain'],
    getType:type=>type==='text/html'?Promise.reject(new DOMException('Unavailable','NotFoundError')):item.getType(type),
   }]
  }})
 })
 await openValues('E1')
 await writeText('new clipboard content')
 await dialog.getByRole('button',{name:'OK',exact:true}).click()
 await expect(dialog).toBeHidden()
 const pasted=[['项目"甲"\t明细\n次行\n','external neighbor'],[null,42]]
 assert.deepEqual(await read('E1:F2'),pasted)
 await page.evaluate(()=>Object.defineProperty(navigator.clipboard,'read',{configurable:true,value:undefined}))
 await writeText(' \t  ')
 await openValues('H1')
 await dialog.getByRole('button',{name:'OK',exact:true}).click()
 await expect(dialog).toBeHidden()
 assert.deepEqual(await read('H1:I1'),[[' ','  ']])
 await page.locator('.qa-btn').first().click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision,{timeout:30000}).not.toBe(file.revision)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 assert.deepEqual(await read('E1:F2'),pasted)
 assert.deepEqual(await read('H1:I1'),[[' ','  ']])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('native Sheets transposes typed workbook values without copying display formats or formulas',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page,context}=f
 const archive=await JSZip.loadAsync(f.original)
 const path='xl/worksheets/sheet1.xml'
 const sheet=await archive.file(path).async('string')
 const data=[
  '<sheetData><row r="1">',
  '<c r="A1" t="inlineStr"><is><r><rPr><b/></rPr><t>Owner</t></r><r><t xml:space="preserve"> 李</t></r></is></c>',
  '<c r="B1" s="1"><v>45292</v></c>',
  '<c r="C1" s="2"><v>0.125</v></c>',
  '<c r="D1" s="3"><v>1234.567</v></c>',
  '<c r="E1" s="2"><f>C1*2</f><v>999</v></c>',
  '<c r="F1" t="b"><v>1</v></c>',
  '</row><row r="3"><c r="H3" s="3"><v>8</v></c></row></sheetData>',
 ].join('')
 archive.file(path,sheet.replace('ref="A1:F3"','ref="A1:H3"').replace(/<sheetData>[\s\S]*?<\/sheetData>/,data))
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Typed values.xlsx')
 await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:f.origin})
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 const select=address=>page.evaluate(address=>{
  const book=window.__genofficeDebug.univerAPI.getActiveWorkbook()
  book.setActiveRange(book.getActiveSheet().getRange(address))
 },address)
 const readCopyMarker=()=>page.evaluate(async()=>{
  for(const item of await navigator.clipboard.read()){
   if(!item.types.includes('text/html')||!item.types.includes('text/plain'))continue
   const html=await(await item.getType('text/html')).text()
   const marker=/data-copy-id="([^\s"]+)"/.exec(html)?.[1]
   if(marker)return {marker,plain:await(await item.getType('text/plain')).text()}
  }
  return null
 })
 await select('A1:F1')
 const formats=()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getSheet()
  return Array.from({length:6},(_,row)=>sheet.getComposedCellStyle(row,7).n?.pattern??'General')
 })
 const destinationFormats=await formats()
 assert.match(destinationFormats[2],/kg/)
 await page.getByRole('button',{name:/^Copy (?:⌘|Ctrl)/}).click()
 await expect.poll(async()=>(await readCopyMarker())?.plain).toContain('Owner')
 const firstMarker=(await readCopyMarker()).marker
 await select('H1')
 await page.keyboard.press('Control+Alt+v')
 const dialog=page.getByRole('dialog',{name:'Paste Special',exact:true})
 await expect(dialog.getByRole('button',{name:'Paste Link'})).toBeEnabled()
 await dialog.getByRole('radio',{name:'Values',exact:true}).check()
 await dialog.getByRole('checkbox',{name:'Transpose'}).check()
 // Delay result application on the first paste and fail it once before retrying.
 await page.evaluate(()=>{
  const facade=Object.getPrototypeOf(window.__genofficeDebug.univerAPI.getFormula())
  const original=facade.onCalculationResultApplied
  const gate=new Promise((resolve,reject)=>{window.rejectPasteCalculation=()=>reject(new Error('Calculation interrupted'))})
  facade.onCalculationResultApplied=async function(timeout){
   facade.onCalculationResultApplied=original
   await original.call(this,timeout)
   document.documentElement.dataset.pasteCalculation='waiting'
   await gate
  }
 })
 const confirm=dialog.getByRole('button',{name:'OK',exact:true})
 await confirm.click()
 await expect(page.locator('html')).toHaveAttribute('data-paste-calculation','waiting')
 await expect(confirm).toBeDisabled()
 await page.evaluate(()=>window.rejectPasteCalculation())
 await expect(dialog.getByRole('alert')).toContainText('Calculation interrupted')
 assert.equal(await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('H1').getValue()),null)
 await confirm.click()
 await expect(dialog).toBeHidden()
 const readValues=()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getSheet()
  return Array.from({length:6},(_,row)=>{
   const cell=sheet.getCellRaw(row,7)
   return [cell?.v??null,cell?.t??null,cell?.f??null,!!cell?.p]
  })
 })
 // Univer stores string, number and boolean cells with type codes 1, 2 and 3.
 const expected=[['Owner 李',1],[45292,2],[0.125,2],[1234.567,2],[0.25,2],[1,3]].map(pair=>[...pair,null,false])
 assert.deepEqual(await readValues(),expected)
 assert.deepEqual(await formats(),destinationFormats)
 // Plain text of the same displayed value is not an internal workbook copy.
 await page.evaluate(()=>navigator.clipboard.writeText('12.50%'))
 await select('A1:D1')
 await page.keyboard.press('Control+Alt+v')
 await expect(dialog.getByRole('radio',{name:'Add',exact:true})).toBeDisabled()
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(dialog).toBeHidden()
 await select('C1')
 await page.getByRole('button',{name:/^Copy (?:⌘|Ctrl)/}).click()
 // The first copied range includes C1, so a plain-text substring can
 // succeed before the new single-cell clipboard write is visible.
 await expect.poll(async()=>{
  const copied=await readCopyMarker()
  return !!copied&&copied.marker!==firstMarker&&copied.plain.trim()==='12.50%'
 }).toBe(true)
 await select('A1:D1')
 await page.keyboard.press('Control+Alt+v')
 await dialog.getByRole('radio',{name:'Values',exact:true}).check()
 await dialog.getByRole('radio',{name:'Add',exact:true}).check()
 await dialog.getByRole('button',{name:'OK',exact:true}).click()
 await expect(dialog).toBeHidden()
 const readAdd=()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getSheet()
  return [sheet.getCellRaw(0,0)?.p?.body?.dataStream,...[1,2,3].map(column=>sheet.getCellRaw(0,column)?.v)]
 })
 const added=['Owner 李\r\n',45292.125,0.25,1234.692]
 assert.deepEqual(await readAdd(),added)
 await page.locator('.qa-btn').first().click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision,{timeout:30000}).not.toBe(file.revision)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 assert.deepEqual(await readValues(),expected)
 assert.deepEqual(await formats(),destinationFormats)
 assert.deepEqual(await readAdd(),added)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('native Sheets keeps shared formulas editable after replacing their master and reopening',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const archive=await JSZip.loadAsync(f.original),path='xl/worksheets/sheet1.xml'
 const sheetData=[
  '<sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1"><f t="shared" si="007" ref="B1:B3">a1*2</f><v>20</v></c></row>',
  '<row r="2"><c r="A2"><v>20</v></c><c r="B2"><f t="shared" si="7"/><v>40</v></c></row>',
  '<row r="3"><c r="A3"><v>30</v></c><c r="B3"><f t="shared" si="+&#55;"/><v>60</v></c></row></sheetData>',
 ].join('')
 archive.file(path,(await archive.file(path).async('string')).replace(/<sheetData>[\s\S]*?<\/sheetData>/,sheetData))
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Shared formulas.xlsx')
 const connectedHeads=[],notifiedHeads=[]
 page.on('websocket',socket=>{
  if(new URL(socket.url()).pathname!=='/realtime')return
  socket.on('framereceived',({payload})=>{
   const message=JSON.parse(payload.toString())
   if(message.type==='state')connectedHeads.push(message.headRevision)
   if(message.type==='file-event')notifiedHeads.push(message.fileEvent.headRevision)
  })
 })
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await ready()
 await expect.poll(()=>connectedHeads,{timeout:10000}).toContain(file.revision)
 const cells=()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  return ['B1','B2','B3'].map(address=>{
   const cell=sheet.getRange(address)
   return [cell.getFormula().toUpperCase(),cell.getValue()]
  })
 })
 await expect.poll(cells).toEqual([['=A1*2',20],['=A2*2',40],['=A3*2',60]])
 await page.evaluate(async()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  await sheet.getRange('A3').setValue(42)
  await sheet.getRange('B1').setValue(11)
 })
 const expected=[['',11],['=A2*2',40],['=A3*2',84]]
 await expect.poll(cells).toEqual(expected)
 await page.locator('.qa-btn').first().click()
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(revision,{timeout:30000}).not.toBe(file.revision)
 const firstRevision=await revision()
 await expect.poll(()=>notifiedHeads,{timeout:10000}).toContain(firstRevision)
 const firstBytes=await f.files.readFile(f.alice.token,file.fileId,firstRevision)
 const saved=await JSZip.loadAsync(firstBytes)
 const xml=await saved.file(path).async('string')
 assert.match(xml,/<f>A2\*2<\/f>/)
 assert.match(xml,/<f>A3\*2<\/f>/)
 assert.doesNotMatch(xml,/t="shared"/)
 await page.reload()
 await ready()
 await expect.poll(()=>connectedHeads,{timeout:10000}).toContain(firstRevision)
 await expect.poll(cells).toEqual(expected)
 await page.evaluate(async()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  await sheet.getRange('B2').setValue('=A2+3')
 })
 const edited=[['',11],['=A2+3',23],['=A3*2',84]]
 await expect.poll(cells).toEqual(edited)
 await page.locator('.qa-btn').first().click()
 await expect.poll(revision,{timeout:30000}).not.toBe(firstRevision)
 const secondRevision=await revision()
 await expect.poll(()=>notifiedHeads,{timeout:10000}).toContain(secondRevision)
 const second=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,secondRevision))
 const stored=await page.evaluate(xml=>{
  const doc=new DOMParser().parseFromString(xml,'application/xml')
  return ['B2','B3'].map(ref=>{
   const cell=doc.querySelector('c[r="'+ref+'"]')
   return [cell.querySelector('f').textContent,cell.querySelector('v')?.textContent]
  })
 },await second.file(path).async('string'))
 assert.deepEqual(stored,[['A2+3','23'],['A3*2','84']])
 await page.reload()
 await ready()
 await expect.poll(cells).toEqual(edited)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,firstRevision),firstBytes)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('native Sheets fills formulas with a Unicode sheet reference and defined name', {timeout:120000}, async t => {
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const archive=await JSZip.loadAsync(f.original), path='xl/worksheets/sheet1.xml'
 const workbook=await archive.file('xl/workbook.xml').async('string')
 archive.file('xl/workbook.xml',workbook.replaceAll('Acceptance','汇总').replace('name="Revenue"','name="库存A1"').replace('$A$2:$A$3','$A$4'))
 const formula='汇总!a1+库存A1'
 const rows=[
  `<row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>${formula}</f><v>17</v></c><c r="C1"><f t="shared" ref="C1:C3" si="0">${formula}</f><v>17</v></c></row>`,
  '<row r="2"><c r="A2"><v>20</v></c><c r="C2"><f t="shared" si="0"/><v>27</v></c></row>',
  '<row r="3"><c r="A3"><v>30</v></c><c r="C3"><f t="shared" si="0"/><v>37</v></c></row>',
  '<row r="4"><c r="A4"><v>7</v></c></row>',
 ]
 archive.file(path,(await archive.file(path).async('string')).replace(/<sheetData>[\s\S]*?<\/sheetData>/,'<sheetData>'+rows.join('')+'</sheetData>'))
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Formula fill.xlsx')
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await ready()
 const result=await page.evaluate(async()=>{
  const {univerAPI,applyOps}=window.__genofficeDebug
  const sheetId=univerAPI.getActiveWorkbook().getActiveSheet().getSheetId()
  return applyOps([{op:'fill_range',sheetId,source:'B1',target:'B1:B3'}])
 })
 assert.equal(result.ok,true,JSON.stringify(result))
 const cells=()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  return ['B2','C2','B3','C3'].map(address=>{
   const cell=sheet.getRange(address)
   return [cell.getFormula(),cell.getValue()]
  })
 })
 const expected=[['=汇总!A2+库存A1',27],['=汇总!A2+库存A1',27],['=汇总!A3+库存A1',37],['=汇总!A3+库存A1',37]]
 await expect.poll(cells).toEqual(expected)
 await page.locator('.qa-btn').first().click()
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(revision,{timeout:30000}).not.toBe(file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
 const xml=await saved.file(path).async('string')
 assert.ok(xml.includes('<f>汇总!A2+库存A1</f>'))
 assert.ok(xml.includes('<f>汇总!A3+库存A1</f>'))
 await page.reload()
 await ready()
 await expect.poll(cells).toEqual(expected)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('native Sheets keeps Unicode references and defined names across row and column edits', {timeout:180000}, async t => {
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const desktop=createXlsxNativeWorker(await sandboxFixture('native'))
 const archive=await JSZip.loadAsync(f.original), path='xl/worksheets/sheet1.xml'
 const wbPath='xl/workbook.xml'
 archive.file(wbPath,(await archive.file(wbPath).async('string'))
  .replace('</sheets>','<sheet name="汇总" sheetId="2" r:id="rId3"/></sheets>')
  .replace('name="Revenue"','name="库存A1"').replace('Acceptance!$A$2:$A$3','汇总!$A$4'))
 const rels='xl/_rels/workbook.xml.rels'
 archive.file(rels,(await archive.file(rels).async('string')).replace('</Relationships>',
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'))
 const types='[Content_Types].xml'
 archive.file(types,(await archive.file(types).async('string')).replace('</Types>',
  '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'))
 const sheet=await archive.file(path).async('string')
 const replaceRows=rows=>sheet.replace(/<sheetData>[\s\S]*?<\/sheetData>/,'<sheetData>'+rows+'</sheetData>')
 archive.file(path,replaceRows('<row r="1"><c r="B1"><f>汇总!A3+库存A1</f><v>37</v></c></row>'))
 archive.file('xl/worksheets/sheet2.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+
  '<row r="3"><c r="A3"><v>30</v></c></row><row r="4"><c r="A4"><v>7</v></c></row></sheetData></worksheet>')
 const source=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,source,'Structural formulas.xlsx')
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await ready()
 const formula=()=>page.evaluate(()=>{
  const cell=window.__genofficeDebug.univerAPI.getActiveWorkbook().getSheetByName('Acceptance').getRange('B1')
  return [cell.getFormula(),cell.getValue()]
 })
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(formula).toEqual(['=汇总!A3+库存A1',37])
 for(const [op,ref,named] of [['insert_rows','A4','$A$5'],['delete_rows','A3','$A$4'],['insert_cols','B3','$B$4'],['delete_cols','A3','$A$4']]){
  const before=await revision()
  const result=await page.evaluate(op=>{
   const {univerAPI,applyOps}=window.__genofficeDebug
   const book=univerAPI.getActiveWorkbook()
   book.setActiveSheet(book.getSheetByName('Acceptance'))
   const at=op.endsWith('rows')?{row:2}:{column:'A'}
   return applyOps([{op,sheetId:book.getSheetByName('汇总').getSheetId(),...at,count:1}])
  },op)
  assert.equal(result.ok,true,JSON.stringify(result))
  const expected='汇总!'+ref+'+库存A1'
  await expect.poll(formula).toEqual(['='+expected,37])
  await page.locator('.qa-btn').first().click()
  await expect.poll(revision,{timeout:30000}).not.toBe(before)
  if(op.startsWith('delete')){
   const active=await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getSheetName())
   assert.equal(active,'Acceptance')
  }
  const bytes=await f.files.readFile(f.alice.token,file.fileId,await revision())
  const saved=await JSZip.loadAsync(bytes)
  const range=await desktop.readRange(bytes,'Acceptance',{startRow:0,endRow:0,startColumn:1,endColumn:1})
  assert.equal(range.cells[0]?.formula,'='+expected)
  assert.ok((await saved.file(path).async('string')).includes('<f>'+expected+'</f>'))
  assert.ok((await saved.file(wbPath).async('string')).includes('汇总!'+named+'</definedName>'))
  await page.reload()
  await ready()
  await expect.poll(formula).toEqual(['='+expected,37])
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('native Sheets pastes a website picture into the originally selected cell',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f,file=f.opened.file
 const url='https://clipboard-images.example/sheet-picture.png'
 const png=new PNG({width:3,height:2});png.data.fill(255)
 const bytes=PNG.sync.write(png)
 let release
 const hold=new Promise(resolve=>{release=resolve})
 let requests=0
 await page.route(url,route=>route.fulfill({status:403}))
 await page.route('**/api/v1/ai/media',async route=>{
  assert.deepEqual(route.request().postDataJSON(),{action:'fetch_image',url})
  assert.ok(route.request().headers()['x-csrf-token'])
  requests++
  await hold
  await route.fulfill({json:{mime:'image/png',base64:bytes.toString('base64')}})
 })
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const canvas=page.locator('canvas[id^="univer-sheet-main-canvas"]')
 await canvas.click({position:{x:120,y:50}})
 const select=address=>page.evaluate(address=>{
  const workbook=window.__genofficeDebug.univerAPI.getActiveWorkbook()
  workbook.setActiveRange(workbook.getActiveSheet().getRange(address))
 },address)
 await select('F4')
 await canvas.evaluate((target,src)=>{
  const clipboardData=new DataTransfer()
  clipboardData.setData('text/html','<meta charset="utf-8"><img src="'+src+'">')
  clipboardData.setData('text/plain',src)
  target.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
 },url)
 try{
  await expect.poll(()=>requests,{timeout:5000}).toBe(1)
  await select('H8')
 }finally{release()}
 await expect(page.locator('.status-msg')).toContainText('Picture inserted')
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('.dyoffice-sheets-download').click()])
 const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
 assert.notEqual(saved.revision,file.revision)
 const downloaded=await readFile(await download.path())
 assert.deepEqual(downloaded,await f.files.readFile(f.alice.token,file.fileId,saved.revision))
 const archive=await JSZip.loadAsync(downloaded)
 const drawings=await archive.file(/^xl\/drawings\/drawing\d+\.xml$/)[0].async('string')
 const anchors=drawings.match(/<xdr:twoCellAnchor\b[^>]*>[\s\S]*?<\/xdr:twoCellAnchor>/g)??[]
 const picture=anchors.find(anchor=>anchor.includes('<xdr:pic>'))
 assert.match(picture??'',/<xdr:from><xdr:col>5<\/xdr:col>[\s\S]*?<xdr:row>3<\/xdr:row>/)
 const media=await Promise.all(archive.file(/^xl\/media\//).map(part=>part.async('nodebuffer')))
 assert.ok(media.some(image=>image.equals(bytes)))
 const sheet=await archive.file('xl/worksheets/sheet1.xml').async('string')
 assert.doesNotMatch(sheet,/clipboard-images\.example/)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
 await page.reload()
 await expect(page.locator('img.xlsx-image')).toBeVisible({timeout:30000})
})

test('workspace locates a linked workbook and picks a source range across tabs',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true,workspaceShell:true}),{page}=f
 const source=f.opened.file
 const archive=await JSZip.loadAsync(f.original)
 const sheet='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
 const relation='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 const link='xl/externalLinks/externalLink1.xml'
 const append=async(path,closing,xml)=>archive.file(path,(await archive.file(path).async('string')).replace(closing,xml+closing))
 const targetUrl=`${f.origin}/api/v1/files/${source.fileId}/content?revision=${source.revision}`
 const externalUrl='https://outside.invalid/calendar.xlsx'
 const externalRequests=[]
 page.on('request',request=>{if(request.url()===externalUrl)externalRequests.push(request.url())})
 await append('xl/workbook.xml','</workbook>','<externalReferences><externalReference r:id="rId99"/><externalReference r:id="rId100"/></externalReferences>')
 for(const [number,target] of [[1,targetUrl],[2,externalUrl]]){
  const link=`xl/externalLinks/externalLink${number}.xml`
  await append('xl/_rels/workbook.xml.rels','</Relationships>',`<Relationship Id="rId${98+number}" Type="${relation}/externalLink" Target="externalLinks/externalLink${number}.xml"/>`)
  await append('[Content_Types].xml','</Types>',`<Override PartName="/${link}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml"/>`)
  archive.file(link,`<externalLink xmlns="${sheet}" xmlns:r="${relation}"><externalBook r:id="rId1"><sheetNames><sheetName val="Acceptance"/></sheetNames></externalBook></externalLink>`)
  archive.file(`xl/externalLinks/_rels/externalLink${number}.xml.rels`,`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relation}/externalLinkPath" Target="${target}" TargetMode="External"/></Relationships>`)
 }
 const {file:formula}=await importFile(f,f.alice.token,await archive.generateAsync({type:'nodebuffer'}),'Linked workbook.xlsx')
 const workspace=createWorkspaceService(f.transactions)
 const sourcesFolder=await workspace.createFolder(f.alice.token,{name:'Workbook sources',parentId:null})
 await workspace.moveFile(f.alice.token,source.fileId,{folderId:sourcesFolder.id})
 await page.goto(f.origin)
 await expect(page.locator('.home')).toBeVisible({timeout:30000})
 const open=async fileId=>page.evaluate(id=>window.aiOffice.openPath(id),fileId)
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 const sourceFrame=frame(source.fileId),editor=frame(formula.fileId)
 await open(formula.fileId)
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:40000})
 await editor.getByRole('button',{name:'Formulas',exact:true}).click()
 await editor.getByRole('button',{name:'External Links',exact:true}).click()
 const links=editor.getByRole('dialog',{name:'External Links',exact:true})
 const externalRow=links.getByRole('row').filter({hasText:externalUrl})
 await expect(externalRow).toBeVisible()
 await expect(externalRow.getByRole('button',{name:'Locate source file',exact:true})).toHaveCount(0)
 await links.getByRole('row').filter({hasText:'acceptance.xlsx'})
  .getByRole('button',{name:'Locate source file',exact:true}).click({timeout:10000})
 const activeTab=()=>page.evaluate(async()=> (await window.aiOfficeTabs.list()).find(tab=>tab.active)?.id)
 await expect.poll(activeTab).toBe('home')
 const home=page.locator('.home')
 await expect(home).toContainText('Workbook sources')
 await expect(home.getByRole('checkbox',{name:'Select acceptance.xlsx',exact:true})).toBeChecked({timeout:15000})
 assert.equal(await page.locator(`iframe[data-document-id="${source.fileId}"]`).count(),0)
 await open(source.fileId)
 await expect(sourceFrame.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:40000})
 await open(formula.fileId)
 await links.locator('.watch-close').click()
 const canvas=editor.locator('canvas[id^="univer-sheet-main-canvas"]')
 await expect(canvas).toBeVisible()
 await canvas.evaluate(()=>{
  const workbook=window.__genofficeDebug.univerAPI.getActiveWorkbook()
  workbook.setActiveRange(workbook.getActiveSheet().getRange('H3'))
 })
 if(!await editor.getByRole('button',{name:/Insert Function/}).isVisible())await editor.getByRole('button',{name:'Formulas',exact:true}).click()
 await editor.getByRole('button',{name:/Insert Function/}).click()
 const catalog=editor.getByRole('dialog',{name:'Insert Function',exact:true})
 await catalog.getByPlaceholder('Search functions…').fill('SUM')
 await catalog.getByRole('option',{name:/^SUM\(/}).click()
 await catalog.getByRole('button',{name:'OK',exact:true}).click()
 const args=editor.getByRole('dialog',{name:'Function Arguments',exact:true})
 await args.locator('.fn-args-external-row').filter({hasText:'acceptance.xlsx'}).getByRole('button',{name:/pick/i}).click({timeout:15000})
 await expect.poll(activeTab).toBe(source.fileId)
 await sourceFrame.locator('canvas[id^="univer-sheet-main-canvas"]').click({position:{x:130,y:50}})
 await expect.poll(activeTab).toBe(formula.fileId)
 const first=args.locator('#fn-arg-0')
 await expect(first).toHaveValue(/^\[1\]Acceptance!\$?[A-Z]+\$?\d+$/)
 const reference=await first.inputValue()
 await args.getByRole('button',{name:'OK',exact:true}).click()
 await expect(args).toBeHidden()
 await expect.poll(()=>canvas.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('H3').getFormula())).toBe('=SUM('+reference+')')
 assert.equal((await f.files.openFile(f.alice.token,source.fileId)).file.revision,source.revision)
 assert.deepEqual(externalRequests,[])
})

for(const format of ['xlsx','xlsm'])test(`workspace imports and opens a local encrypted ${format.toUpperCase()} after one correct password`,{timeout:180000},async t=>{
 const f=await fixture(t,{nodeEngine:true,workspaceShell:true}),{page}=f
 const plain=format==='xlsm'?await macroWorkbook(f.original):f.original
 const name=`local-encrypted.${format}`,secret='  表格🔑 ',encrypted=Buffer.from(officeCrypto.encrypt(plain,{password:secret}))
 await f.preferences.update(f.alice.token,{language:'zh'})
 await page.goto(f.origin)
 await page.getByRole('button',{name:/^打开本地文件/}).click()
 const dialog=page.getByRole('dialog',{name:'上传文件',exact:true})
 await dialog.locator('input[type=file]').setInputFiles({name,mimeType:'application/octet-stream',buffer:encrypted})
 await dialog.getByRole('button',{name:'开始上传（1）'}).click()
 const prompt=dialog.getByLabel(`输入 ${name} 的工作簿密码`)
 await expect(prompt).toBeFocused()
 const countImported=async()=>(await f.files.listFiles(f.alice.token)).files.filter(file=>file.name===name)
 assert.equal((await countImported()).length,0)
 await prompt.fill('wrong password')
 await dialog.getByRole('button',{name:'确认密码'}).click()
 await expect(dialog.getByRole('alert')).toContainText('工作簿密码错误')
 assert.equal((await countImported()).length,0)
 await expect(prompt).toHaveValue('')
 await prompt.fill(secret)
 await prompt.press('Enter')
 await expect(dialog).toContainText('已上传并打开',{timeout:35000})
 await dialog.getByRole('button',{name:'完成',exact:true}).click()
 const native=page.frameLocator(`iframe[title="${name}"]`)
 await expect(native.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:55000})
 await expect.poll(()=>native.locator('html').evaluate(element=>element.ownerDocument.defaultView.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A1').getValue()),{timeout:20000}).toBe('Revenue')
 await expect(native.locator('.encrypted-workbook-password-dialog')).toHaveCount(0)
 assert.equal((await countImported()).length,1)
 const [{id}]=await countImported(),opened=await f.files.openFile(f.alice.token,id)
 assert.equal(opened.format,format)
 assert.equal(opened.workbookPasswordProtected,true)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,opened.file.revision),encrypted)
 if(format==='xlsm'){
  await native.locator('html').evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(73))
  await page.getByRole('tab',{name,exact:true}).focus()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(native.locator('.app-toast')).toHaveText('已保存。',{timeout:45000})
  const {file:saved}=await f.files.openFile(f.alice.token,id)
  assert.notEqual(saved.revision,opened.file.revision)
  const bytes=await f.files.readFile(f.alice.token,id,saved.revision)
  assert.equal(bytes.subarray(0,8).toString('hex'),'d0cf11e0a1b11ae1')
  const zip=await JSZip.loadAsync(await officeCrypto.decrypt(bytes,{password:secret}))
  assert.deepEqual(await zip.file('xl/vbaProject.bin').async('nodebuffer'),vbaFixture)
  assert.match(await zip.file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*r="A2"[^>]*>\s*<v>73<\/v>/)
 }
 await native.locator('html').evaluate(element=>{element.ownerDocument.defaultView.location.reload()})
 const reopen=native.locator('.encrypted-workbook-password-dialog')
 await expect(reopen).toBeVisible({timeout:30000})
 if(format==='xlsm'){
  const input=reopen.locator('input[type=password]')
  await input.fill(secret)
  await input.press('Enter')
  await expect.poll(()=>native.locator('html').evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(73)
 }
})

test('Web XLSX prompts for a password and saves edits as a protected revision',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const workbookPassword='表格 password fixture',zip=await JSZip.loadAsync(f.original)
 const path='xl/worksheets/sheet1.xml',xml=await zip.file(path).async('string')
 const modified=xml.replace(/<c\b[^>]*\br="A1"[^>]*>[\s\S]*?<\/c>/,'<c r="A1" t="inlineStr"><is><t>Locked workbook fixture</t></is></c>')
 assert.notEqual(modified,xml)
 zip.file(path,modified)
 const encrypted=Buffer.from(officeCrypto.encrypt(await zip.generateAsync({type:'nodebuffer'}),{password:workbookPassword}))
 const stage=await f.files.stageUpload(f.alice.token,{name:'locked.xlsx',size:encrypted.length})
 await f.files.receiveUpload(f.alice.token,stage.uploadId,encrypted,{password:workbookPassword})
 const {file}=await f.files.finishUpload(f.alice.token,stage.uploadId)
 const unlock=async value=>{
  const dialog=page.getByRole('dialog',{name:'Open password-protected workbook'})
  await dialog.getByLabel('Password').fill(value)
  const response=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/sheets/unlock'))
  await dialog.getByRole('button',{name:'Open',exact:true}).click()
  return (await response).status()
 }
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 assert.equal(await unlock('wrong password'),422)
 await expect(page.getByRole('alert')).toContainText('The workbook password is incorrect.')
 assert.equal(await unlock(workbookPassword),200)
 await expect.poll(async()=>page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A1').getValue()),{timeout:25000}).toBe('Locked workbook fixture')
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),encrypted)
 const current=()=>f.files.openFile(f.alice.token,file.fileId)
 let latest=file.revision
 for(const value of [73,89]){
  const prior=latest
  const reopened=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/sheets/inspect')&&response.request().postDataJSON()?.revision!==prior)
  await page.evaluate(value=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(value),value)
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async()=>(await current()).file.revision,{timeout:16000}).not.toBe(latest)
  const saved=await current()
  latest=saved.file.revision
  assert.equal(saved.workbookPasswordProtected,true)
  const stored=await f.files.readFile(f.alice.token,file.fileId,latest)
  assert.equal(stored.subarray(0,8).toString('hex'),'d0cf11e0a1b11ae1')
  const decrypted=await JSZip.loadAsync(await officeCrypto.decrypt(stored,{password:workbookPassword}))
  assert.match(await decrypted.file(path).async('string'),new RegExp(`<c\\b[^>]*r="A2"[^>]*><v>${value}<\\/v>`))
  assert.equal((await reopened).status(),200)
  await expect.poll(async()=>page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:20000}).toBe(value)
 }
 await page.reload()
 await expect(page.getByRole('dialog',{name:'Open password-protected workbook'})).toBeVisible()
 assert.equal(await unlock(workbookPassword),200)
 await expect.poll(async()=>page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:20000}).toBe(89)
 assert.equal((await current()).file.revision,latest)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),encrypted)
})

test('Review changes an encrypted XLSX password and reconciles a lost commit receipt',{timeout:160000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f,token=f.alice.token
 const oldPassword='Old workbook password',newPassword='  新密码 🔑 '
 const ciphertext=Buffer.from(officeCrypto.encrypt(f.original,{password:oldPassword}))
 const upload=await f.files.stageUpload(token,{name:'change-password.xlsx',size:ciphertext.length})
 await f.files.receiveUpload(token,upload.uploadId,ciphertext,{password:oldPassword})
 const {file}=await f.files.finishUpload(token,upload.uploadId),id=file.fileId
 await page.goto(`${f.origin}/native-xlsx/?fileId=${id}`)
 const open=page.getByRole('dialog',{name:'Open password-protected workbook'})
 const unlock=async password=>{
  await open.getByLabel('Password').fill(password)
  await open.getByRole('button',{name:'Open',exact:true}).click()
 }
 const cell=()=>page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue())
 const edit=value=>page.evaluate(value=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(value),value)
 const current=()=>f.files.openFile(token,id)
 const decrypt=async(revision,password)=>JSZip.loadAsync(await officeCrypto.decrypt(await f.files.readFile(token,id,revision),{password}))
 const sheetXml=workbook=>workbook.file('xl/worksheets/sheet1.xml').async('string')
 let allowUnlock,unlockRequested
 const pauseUnlock=new Promise(resolve=>{allowUnlock=resolve}),requestStarted=new Promise(resolve=>{unlockRequested=resolve})
 await page.route('**/sheets/unlock',async route=>{unlockRequested();await pauseUnlock;await route.continue()},{times:1})
 try{
  await unlock(oldPassword)
  await requestStarted
  assert.equal(await page.evaluate(()=>window.dyofficeEditorDispose()),false)
 }finally{allowUnlock()}
 await expect.poll(cell,{timeout:25000}).toBe(12.5)
 await page.getByRole('button',{name:'Review',exact:true}).click()
 await edit(97)
 await page.locator('.ribbon-tool[data-tip="Change Password"]').click()
 const dialog=page.getByRole('dialog',{name:'Change workbook password'})
 await dialog.getByLabel('New password',{exact:true}).fill(newPassword)
 await dialog.getByLabel('Confirm new password',{exact:true}).fill('different')
 await dialog.getByRole('button',{name:'Update Password',exact:true}).click()
 await expect(dialog.getByRole('alert')).toHaveText('The passwords do not match.')
 assert.equal((await current()).file.revision,file.revision)

 let rotationUpload,rotationGrant,rotationProof,receiptLost=false,prepares=0
 const commitAttempts=[]
 await page.route('**/sheets/password-uploads',async route=>{
  prepares++
  rotationGrant=route.request().postDataJSON().unlockId
  rotationProof=(await route.request().allHeaders())['x-csrf-token']
  const response=await route.fetch()
  rotationUpload=(await response.json()).uploadId
  await route.fulfill({response})
 })
 await page.route('**/commits',async route=>{
  const input=route.request().postDataJSON()
  if(input.uploadId!==rotationUpload)return route.continue()
  commitAttempts.push(input)
  if(receiptLost)return route.continue()
  const result=await route.fetch()
  receiptLost=result.ok()
  if(receiptLost){
   // The editor must also recover if the original in-memory grant is gone.
   const lock=await page.request.post(`${f.origin}/api/v1/files/${id}/sheets/lock`,{
    headers:{origin:f.origin,'x-csrf-token':rotationProof},data:{revision:input.baseRevision,unlockId:rotationGrant},
   })
   assert.equal(lock.status(),200)
  }
  await route.abort()
 })
 await dialog.getByLabel('Confirm new password',{exact:true}).fill(newPassword)
 await dialog.getByRole('button',{name:'Update Password',exact:true}).click()
 const confirm=dialog.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:40000})
 assert.equal(receiptLost,true)
 await confirm.click()
 await expect(dialog).not.toBeVisible({timeout:25000})
 assert.equal(prepares,1)
 assert.equal(commitAttempts.length,2)
 assert.deepEqual(commitAttempts[0],commitAttempts[1])
 const rotated=(await current()).file.revision
 assert.match(await sheetXml(await decrypt(rotated,newPassword)),/<c\b[^>]*r="A2"[^>]*><v>97<\/v>/)
 await expect.poll(cell).toBe(97)

 await edit(108)
 await page.keyboard.press('ControlOrMeta+s')
 await expect.poll(async()=>(await current()).file.revision,{timeout:25000}).not.toBe(rotated)
 const saved=(await current()).file.revision
 assert.match(await sheetXml(await decrypt(saved,newPassword)),/<c\b[^>]*r="A2"[^>]*><v>108<\/v>/)
 assert.deepEqual(await f.files.readFile(token,id,file.revision),ciphertext)
 await page.reload()
 await unlock(oldPassword)
 await expect(open.getByRole('alert')).toHaveText('The workbook password is incorrect.')
 await unlock(newPassword)
 await expect.poll(cell,{timeout:25000}).toBe(108)
})

for(const encrypted of [false,true])test(`Web XLSX refreshes a web query and saves the ${encrypted?'encrypted':'plain'} workbook`,{timeout:120000},async t=>{
 const source='https://data.example.test/revenue.csv'
 const fetched=[]
 let releaseSecond
 const pause=new Promise(resolve=>{releaseSecond=resolve})
 const f=await fixture(t,{nodeEngine:true,sheetsQueryFetcher:async url=>{
  fetched.push(url)
  if(fetched.length===2)await pause
  return {headers:['Fresh revenue'],rows:[['24.5']]}
 }}),{page}=f
 const zip=await JSZip.loadAsync(f.original)
 const book='xl/workbook.xml'
 const rel='xl/_rels/workbook.xml.rels'
 const ct='[Content_Types].xml'
 const sheet='xl/worksheets/sheet1.xml'
 const relationships='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 const spreadsheet='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
 zip.file(book,(await zip.file(book).async('string')).replace('</definedNames>',
  '<definedName name="ExternalData_1" localSheetId="0" hidden="1">Acceptance!$A$1:$A$3</definedName></definedNames>'))
 zip.file(rel,(await zip.file(rel).async('string')).replace('</Relationships>',
  `<Relationship Id="rId900" Type="${relationships}/connections" Target="connections.xml"/></Relationships>`))
 zip.file('xl/connections.xml',`<connections xmlns="${spreadsheet}"><connection id="7" name="Revenue feed" type="4"><webPr url="${source}"/></connection></connections>`)
 zip.file('xl/queryTables/queryTable1.xml',`<queryTable xmlns="${spreadsheet}" name="ExternalData_1" connectionId="7"/>`)
 const sheetRels='xl/worksheets/_rels/sheet1.xml.rels'
 const current=await zip.file(sheetRels)?.async('string')??'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
 zip.file(sheetRels,current.replace('</Relationships>',
  `<Relationship Id="rId900" Type="${relationships}/queryTable" Target="../queryTables/queryTable1.xml"/></Relationships>`))
 zip.file(ct,(await zip.file(ct).async('string')).replace('</Types>',
  '<Override PartName="/xl/connections.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml"/>'+
  '<Override PartName="/xl/queryTables/queryTable1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.queryTable+xml"/></Types>'))
 const original=await zip.generateAsync({type:'nodebuffer'})
 const password='Web query workbook fixture'
 const imported=encrypted?Buffer.from(officeCrypto.encrypt(original,{password})):original
 const upload=await f.files.stageUpload(f.alice.token,{name:'Web query.xlsx',size:imported.length})
 await f.files.receiveUpload(f.alice.token,upload.uploadId,imported,encrypted?{password}:undefined)
 const {file}=await f.files.finishUpload(f.alice.token,upload.uploadId)
 const unlock=async()=>{
  if(!encrypted)return
  const dialog=page.getByRole('dialog',{name:'Open password-protected workbook'})
  await dialog.getByLabel('Password').fill(password)
  await dialog.getByRole('button',{name:'Open',exact:true}).click()
 }
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await unlock()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await page.getByRole('button',{name:'Data',exact:true}).click()
 const refresh=async()=>{
  await page.getByRole('button',{name:'Refresh query',exact:true}).click({timeout:10000})
  await page.getByRole('option',{name:'Revenue feed — data.example.test',exact:true}).click()
 }
 const reply=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/sheets/web-query'))
 await refresh()
 assert.equal((await reply).status(),200)
 const cell=address=>page.evaluate(address=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange(address).getValue(),address)
 await expect.poll(()=>cell('A2'),{timeout:15000}).toBe(24.5)
 assert.equal(await cell('A1'),'Fresh revenue')
 assert.ok([null,undefined,''].includes(await cell('A3')))
 assert.deepEqual(fetched,[source])
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await page.keyboard.press('ControlOrMeta+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(revision,{timeout:15000}).not.toBe(file.revision)
 const committed=await revision()
 const savedBytes=await f.files.readFile(f.alice.token,file.fileId,committed)
 const saved=await JSZip.loadAsync(encrypted?await officeCrypto.decrypt(savedBytes,{password}):savedBytes)
 assert.match(await saved.file(sheet).async('string'),/<c\b[^>]*r="A2"[^>]*><v>24\.5<\/v>/)
 assert.equal(await saved.file('xl/connections.xml').async('string'),await zip.file('xl/connections.xml').async('string'))
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),imported)
 await page.reload()
 await unlock()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await expect.poll(()=>cell('A2'),{timeout:10000}).toBe(24.5)
 await page.getByRole('button',{name:'Data',exact:true}).click()
 await refresh()
 try {
  await expect.poll(()=>fetched.length,{timeout:15000}).toBe(2)
  await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(88))
 } finally {
  releaseSecond()
 }
 await expect(page.locator('.workbook-status')).toHaveText('Could not refresh Revenue feed',{timeout:15000})
 assert.equal(await cell('A2'),88)
 assert.deepEqual(fetched,[source,source])
 assert.equal(await revision(),committed)
})

for(const encrypted of [false,true])test(`Web XLSX Save As copies unsaved cells from a ${encrypted?'protected':'plain'} workbook`,{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true}), {page}=f
 const password='Protected workbook copy fixture'
 const workspace=createWorkspaceService(f.transactions)
 const reportFolder=await workspace.createFolder(f.alice.token,{name:'Reports',parentId:null})
 const originalBytes=encrypted?Buffer.from(officeCrypto.encrypt(f.original,{password})):f.original
 let original=f.opened.file
 if(encrypted){
  const upload=await f.files.stageUpload(f.alice.token,{name:'protected.xlsx',size:originalBytes.length})
  await f.files.receiveUpload(f.alice.token,upload.uploadId,originalBytes,{password})
  original=(await f.files.finishUpload(f.alice.token,upload.uploadId)).file
 }
 const unlock=async(target=page)=>{
  if(!encrypted)return
  const prompt=target.getByRole('dialog',{name:'Open password-protected workbook'})
  await prompt.getByLabel('Password').fill(password)
  await prompt.getByRole('button',{name:'Open',exact:true}).click()
 }
 const cell=(target=page)=>target.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue())
 await page.goto(f.origin+'/native-xlsx/?fileId='+original.fileId)
 await unlock()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await expect.poll(cell,{timeout:30000}).toBe(12.5)
 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(21.25))
 await page.getByRole('button',{name:'File',exact:true}).click()
 const saveAs=page.getByRole('group',{name:'File',exact:true}).getByRole('button',{name:'Save As',exact:true})
 await expect(saveAs).toBeEnabled()
 await saveAs.click()
 const dialog=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 const input=dialog.getByRole('textbox',{name:'File name'})
 await expect(input).toHaveValue(encrypted?'protected.xlsx':'acceptance.xlsx')
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(dialog).toHaveCount(0)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,encrypted?2:1)
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await input.fill('Manual workbook copy')
 await dialog.getByRole('combobox',{name:'Folder',exact:true}).selectOption(reportFolder.id)
 if(encrypted){
  await page.route('**/api/v1/uploads/*/finish',async route=>{
   const response=await route.fetch()
   assert.ok(response.ok())
   const result=await response.json()
   await route.fulfill({response,json:{...result,file:{...result.file,size:result.file.size+1}}})
  },{times:1})
 }
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 if(encrypted)await page.getByRole('button',{name:'Confirm copy save',exact:true}).click()
 await expect(page.getByText('Saved copy: Manual workbook copy.xlsx',{exact:true})).toBeVisible({timeout:30000})
 const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Manual workbook copy.xlsx')
 assert.ok(copy)
 assert.ok((await workspace.listFiles(f.alice.token,{folderId:reportFolder.id})).files.some(item=>item.id===copy.id))
 const stored=await f.files.readFile(f.alice.token,copy.id,copy.revision)
 const copyHead=await f.files.openFile(f.alice.token,copy.id)
 assert.equal(copyHead.workbookPasswordProtected,encrypted?true:undefined)
 const archive=await JSZip.loadAsync(encrypted?await officeCrypto.decrypt(stored,{password}):stored)
 assert.match(await archive.file('xl/worksheets/sheet1.xml').async('string'),/<c\b[^>]*r="A2"[^>]*><v>21\.25<\/v>/)
 assert.equal((await f.files.openFile(f.alice.token,original.fileId)).file.revision,original.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,original.fileId,original.revision),originalBytes)
 await expect.poll(cell).toBe(21.25)
 await expect(page.getByRole('button',{name:/^Save \(/})).toBeEnabled()
 const copyPage=await f.context.newPage()
 await copyPage.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await copyPage.goto(f.origin+'/native-xlsx/?fileId='+copy.id)
 await unlock(copyPage)
 await expect.poll(()=>cell(copyPage),{timeout:30000}).toBe(21.25)
})

async function capturePrintedWorkbook(page) {
 await page.evaluate(()=>{
  const append=document.body.append
  document.body.append=function(...children){
   for(const frame of children){
    if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
    frame.addEventListener('load',()=>{
     const target=frame.contentWindow
     const browserPrint=target.print.bind(target)
     target.print=()=>{
      window.printedWorkbook={
       title:target.document.title,
       pages:target.document.querySelectorAll('.page').length,
       html:frame.srcdoc,
      }
      browserPrint()
     }
    },{capture:true,once:true})
   }
   return append.apply(this,children)
  }
 })
}

test('Web XLSX saves whole-row and whole-column ribbon print areas and reopens each selection',{timeout:150000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f,{file}=f.opened
 const current=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const ready=()=>expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 const preview=dialog.frameLocator('iframe[title="Print"]')
 const checkPreview=async(scope,inside,outside)=>{
  await page.keyboard.press('ControlOrMeta+p')
  await dialog.getByRole('combobox',{name:'Print',exact:true}).selectOption(scope)
  await expect(preview.getByText(inside,{exact:true})).toHaveCount(1)
  await expect(preview.getByText(outside,{exact:true})).toHaveCount(0)
  await expect(preview.getByText('Outside both',{exact:true})).toHaveCount(0)
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 }
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await ready()
 await page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  sheet.getRange('B8').setValue('Column marker')
  sheet.getRange('D1').setValue('Row marker')
  sheet.getRange('A8').setValue('Outside both')
 })
 for(const [axis,area,inside,outside] of [
  ['column',"'Acceptance'!$B:$B",'Column marker','Row marker'],
  ['row',"'Acceptance'!$1:$1",'Row marker','Column marker'],
 ]){
  assert.equal(await page.evaluate(async axis=>{
   const api=window.__genofficeDebug.univerAPI
   const book=api.getActiveWorkbook()
   book.setActiveRange(book.getActiveSheet().getRange('B1'))
   return api.executeCommand('genoffice.command.select-whole-'+axis)
  },axis),true)
  await checkPreview('selection',inside,outside)
  await page.getByRole('button',{name:'Page Layout',exact:true}).click()
  await page.getByRole('button',{name:'Print Area',exact:true}).click()
  await page.getByRole('option',{name:'Set Print Area',exact:true}).click()
  const before=await current()
  await page.getByRole('button',{name:/^Save \(/}).click()
  await expect.poll(current,{timeout:30000}).not.toBe(before)
  const bytes=await f.files.readFile(f.alice.token,file.fileId,await current())
  const zip=await JSZip.loadAsync(bytes)
  const xml=await zip.file('xl/workbook.xml').async('string')
  assert.ok(xml.includes(`name="_xlnm.Print_Area" localSheetId="0">${area}</definedName>`),xml)
  await page.reload()
  await ready()
  await checkPreview('active',inside,outside)
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),f.original)
})

test('editing print settings on a copied worksheet retains inherited breaks and scopes its print area',{timeout:150000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const zip=await JSZip.loadAsync(f.original)
 const part='xl/worksheets/sheet1.xml'
 const breaks='<rowBreaks count="1" manualBreakCount="1"><brk id="5" max="16383" man="1"/></rowBreaks>'+
  '<colBreaks count="1" manualBreakCount="1"><brk id="3" max="1048575" man="1"/></colBreaks>'
 const layout='<pageSetup orientation="landscape"/><headerFooter><oddHeader>&amp;CQuarterly review</oddHeader><oddFooter>&amp;LInternal copy</oddFooter></headerFooter>'
 zip.file(part,(await zip.file(part).async('string')).replace(/<drawing [^>]*\/>/,layout+breaks))
 const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'Page breaks.xlsx')
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await expect(page.getByRole('tab',{name:'Acceptance',exact:true})).toBeVisible()
 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A1:A3').activate())
 await page.getByRole('button',{name:'Page Layout',exact:true}).click()
 await page.getByRole('button',{name:'Print Area',exact:true}).click()
 await page.getByRole('option',{name:'Set Print Area',exact:true}).click()
 await expect(page.locator('.workbook-status')).toContainText('A1:A3')
 const copyName="Manager's copy"
 await page.evaluate(async name=>{
  const api=window.__genofficeDebug.univerAPI,book=api.getActiveWorkbook(),source=book.getSheetByName('Acceptance')
  if(!await api.executeCommand('sheet.command.copy-sheet',{unitId:book.getId(),subUnitId:source.getSheetId()}))throw Error('copy failed')
  const copy=book.getSheets().find(sheet=>sheet.getSheetId()!==source.getSheetId())
  copy.setName(name)
  book.setActiveSheet(copy)
  copy.getRange('F9').activate()
 },copyName)
 await page.keyboard.press('ControlOrMeta+p')
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 await expect(dialog.getByRole('combobox',{name:'Orientation',exact:true})).toHaveValue('landscape')
 const preview=dialog.frameLocator('iframe[title="Print"]')
 await expect(preview.getByText('Quarterly review',{exact:true}).first()).toBeVisible()
 await expect(preview.getByText('Internal copy',{exact:true}).first()).toBeVisible()
 await expect(preview.getByText('Revenue',{exact:true}).first()).toBeVisible()
 await expect(preview.getByText('Named formula',{exact:true})).toHaveCount(0)
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 await page.getByRole('button',{name:/^Header & Footer/}).click()
 const editor=page.getByRole('dialog',{name:'Header & Footer',exact:true})
 const centerHeader=editor.getByRole('textbox',{name:'Header · Center',exact:true})
 await expect(centerHeader).toHaveValue('Quarterly review')
 await expect(editor.getByRole('textbox',{name:'Footer · Left',exact:true})).toHaveValue('Internal copy')
 await centerHeader.fill('Manager review')
 await editor.getByRole('button',{name:'OK',exact:true}).click()
 await page.getByRole('button',{name:'Page Layout',exact:true}).click()
 await page.getByRole('button',{name:'Breaks',exact:true}).click()
 await page.getByRole('option',{name:'Insert Page Break',exact:true}).click()
 await expect(page.locator('.workbook-status')).toContainText(/break inserted/i)
 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B2:F9').activate())
 await page.getByRole('button',{name:'Print Area',exact:true}).click()
 await page.getByRole('option',{name:'Set Print Area',exact:true}).click()
 await expect(page.locator('.workbook-status')).toContainText('B2:F9')
 await page.getByRole('button',{name:/^Save \(/}).click()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:30000}).not.toBe(file.revision)
 const saved=await f.files.readFile(f.alice.token,file.fileId,await head())
 const inspection=await f.native.inspect(saved)
 const copy=inspection.sheets.find(sheet=>sheet.name===copyName)
 assert.equal(copy.printArea,"'Manager''s copy'!$B$2:$F$9")
 assert.equal(inspection.sheets.find(sheet=>sheet.name==='Acceptance').printArea,"'Acceptance'!$A$1:$A$3")
 const cell={startRow:0,endRow:0,startColumn:0,endColumn:0}
 for(const [name,rows,cols] of [['Acceptance',[5],[3]],[copyName,[5,8],[3,5]]]){
  const range=await f.native.readRange(saved,name,cell)
  assert.equal(range.pageSetup.oddHeader,name===copyName?'&CManager review':'&CQuarterly review')
  assert.equal(range.pageSetup.oddFooter,'&LInternal copy')
  assert.deepEqual(range.rowBreaks,rows)
  assert.deepEqual(range.colBreaks,cols)
 }
})

test('Web XLSX preview and PDF honor saved whole-column, whole-row and cell print areas',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true})
 const zip=await JSZip.loadAsync(f.original)
 const workbook=await zip.file('xl/workbook.xml').async('string')
 zip.file('xl/workbook.xml',workbook.replace('</definedNames>',
  '<definedName name="_xlnm.Print_Area" localSheetId="0">Acceptance!$B:$B,Acceptance!$4:$4,Acceptance!$E$6</definedName></definedNames>'))
 const worksheet=await zip.file('xl/worksheets/sheet1.xml').async('string')
 const markers=[['A1','Outside'],['B2','Column'],['B4','Overlap'],['D4','Row'],['E6','Cell']]
 const rows=[1,2,4,6].map(row=>{
  const cells=markers.filter(([address])=>Number(address.slice(1))===row)
   .map(([address,value])=>`<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')
  return `<row r="${row}">${cells}</row>`
 }).join('')
 zip.file('xl/worksheets/sheet1.xml',worksheet.replace('ref="A1:F3"','ref="A1:E6"').replace('width="18"','width="10"')
  .replace(/<sheetData>.*?<\/sheetData>/s,'<sheetData>'+rows+'</sheetData>').replace(/<drawing [^>]*\/>/,''))
 const bytes=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Mixed areas.xlsx')
 const {page}=f
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Page Break Preview',exact:true}).click()
 await expect(page.locator('.page-break-outline')).toHaveCount(3,{timeout:15000})
 await expect(page.locator('.page-break-watermark')).toHaveText(['Page 1','Page 2','Page 3'])
 await page.getByRole('button',{name:'Normal',exact:true}).click()
 await expect(page.locator('.page-break-outline, .page-break-watermark')).toHaveCount(0)
 await page.keyboard.press('ControlOrMeta+p')
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 const pages=dialog.frameLocator('iframe[title="Print"]').locator('.page')
 const expected=[['Column','Overlap'],['Overlap','Row'],['Cell']]
 await expect(pages).toHaveCount(expected.length)
 for(const [index,values] of expected.entries()){
  for(const [,marker] of markers){
   await expect(pages.nth(index).getByText(marker,{exact:true})).toHaveCount(values.includes(marker)?1:0)
  }
 }
 await capturePrintedWorkbook(page)
 await dialog.getByRole('button',{name:'Print to PDF',exact:true}).click()
 await expect(dialog).toBeHidden()
 const printed=await page.evaluate(()=>window.printedWorkbook)
 const pdfPage=await f.context.newPage()
 await pdfPage.setContent(printed.html)
 const pdfBytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
 const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
 const task=getDocument({data:Uint8Array.from(pdfBytes)})
 try{
  const pdf=await task.promise
  assert.equal(pdf.numPages,expected.length)
  for(const [index,values] of expected.entries()){
   const content=await (await pdf.getPage(index+1)).getTextContent()
   assert.deepEqual(content.items.map(item=>item.str).filter(value=>value.trim()),values)
  }
 }finally{
  await task.destroy()
  await pdfPage.close()
 }
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('Web XLSX grid and print preview agree on a sheet fitted to one page high',{timeout:180000},async t=>{
 const f=await fixture(t,{nodeEngine:true}),{page}=f
 const archive=await JSZip.loadAsync(f.original)
 const rows=Array.from({length:5},(_,index)=>{
  const row=index+1
  return `<row r="${row}" ht="160" customHeight="1"><c r="A${row}" t="inlineStr"><is><t>Item ${row}</t></is></c></row>`
 })
 archive.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
  '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:A5"/><sheetData>'+rows.join('')+'</sheetData>'+
  '<pageSetup paperSize="9" fitToWidth="0" fitToHeight="1" firstPageNumber="8" useFirstPageNumber="1"/>'+
  '<headerFooter><oddFooter>&amp;CPrinted page &amp;P</oddFooter></headerFooter>'+
  '<rowBreaks count="1" manualBreakCount="1"><brk id="2" max="16383" man="1"/></rowBreaks></worksheet>')
 const bytes=await archive.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Fit height.xlsx')
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:60000})
 await page.getByRole('button',{name:'View',exact:true}).click()
 await page.getByRole('button',{name:'Page Break Preview',exact:true}).click()
 const watermarks=page.locator('.page-break-watermark')
 await expect(watermarks).toHaveText(['Page 8'],{timeout:15000})
 await expect(page.locator('.page-break-row')).toHaveCount(0)
 await page.keyboard.press('ControlOrMeta+p')
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 const sheets=dialog.frameLocator('iframe[title="Print"]').locator('.page')
 await expect(sheets).toHaveCount(1,{timeout:15000})
 for(const value of ['Item 1','Item 5','Printed page 8']) await expect(sheets.getByText(value,{exact:true})).toBeVisible()
 await capturePrintedWorkbook(page)
 await dialog.getByRole('button',{name:'Print to PDF',exact:true}).click()
 await expect(dialog).toBeHidden()
 const printedHtml=await page.evaluate(()=>window.printedWorkbook.html)
 await page.getByRole('button',{name:'Normal',exact:true}).click()
 await expect(watermarks).toHaveCount(0)
 await page.close()
 const pdfPage=await f.context.newPage()
 try{
  await pdfPage.setContent(printedHtml)
  const pdfBytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:Uint8Array.from(pdfBytes)})
  try{
   const pdf=await task.promise
   assert.equal(pdf.numPages,1)
   const content=await (await pdf.getPage(1)).getTextContent()
   const text=content.items.map(item=>item.str).filter(value=>value.trim())
   assert.deepEqual(text.sort(),['Item 1','Item 2','Item 3','Item 4','Item 5','Printed page 8'])
  }finally{await task.destroy()}
 }finally{await pdfPage.close()}
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('Web XLSX exports a later worksheet page with its preview header and footer',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true})
 const zip=await JSZip.loadAsync(f.original)
 const appendXml=async(path,closing,fragment)=>{
  const xml=await zip.file(path).async('string')
  zip.file(path,xml.replace(closing,fragment+closing))
 }
 await appendXml('xl/workbook.xml','</sheets>','<sheet name="Ledger" sheetId="2" r:id="rId3"/>')
 await appendXml('xl/_rels/workbook.xml.rels','</Relationships>',
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>')
 await appendXml('[Content_Types].xml','</Types>',
  '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
 zip.file('xl/worksheets/sheet2.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
  '<cols><col min="1" max="1" width="24" customWidth="1"/></cols>'+
  '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Ledger balance</t></is></c></row></sheetData>'+
  '<pageSetup paperSize="5" orientation="landscape" useFirstPageNumber="1" firstPageNumber="8"/><headerFooter differentFirst="1">'+
  '<oddHeader>&amp;CRegular</oddHeader><firstHeader>&amp;CFirst sheet page - &amp;A</firstHeader>'+
  '<firstFooter>&amp;CPrinted &amp;P of &amp;N</firstFooter></headerFooter></worksheet>')
 const bytes=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,bytes,'Workbook numbering.xlsx')
 const {page}=f
 await page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await page.keyboard.press('ControlOrMeta+p')
 const dialog=page.getByRole('dialog',{name:'Print',exact:true})
 await dialog.getByRole('combobox',{name:'Print',exact:true}).selectOption('workbook')
 const pages=dialog.frameLocator('iframe[title="Print"]').locator('.page')
 await expect(pages.last().getByText('Ledger balance',{exact:true})).toHaveCount(1,{timeout:30000})
 const physicalPage=await pages.count()
 assert.ok(physicalPage>1)
 const pane=dialog.getByRole('region',{name:'Print',exact:true})
 const frame=dialog.locator('iframe[title="Print"]')
 const frameSize=()=>frame.evaluate(element=>[element.clientWidth,element.clientHeight])
 const firstSize=await frameSize()
 assert.ok(firstSize[0]<firstSize[1],'The first sheet uses portrait paper')
 await pane.focus()
 await page.keyboard.press('End')
 await expect(pages.last()).toBeVisible()
 await expect.poll(frameSize).toEqual([14*96,8.5*96])
 await page.keyboard.press('Home')
 await expect(pages.first()).toBeVisible()
 await expect.poll(frameSize).toEqual(firstSize)
 const header='First sheet page - Ledger',footer=`Printed 8 of ${physicalPage}`
 for(const value of [header,footer]) await expect(pages.last().getByText(value,{exact:true})).toHaveCount(1)
 await dialog.getByRole('combobox',{name:'Pages',exact:true}).selectOption('range')
 for(const name of ['From','To']) await dialog.getByRole('spinbutton',{name,exact:true}).fill(String(physicalPage))
 await capturePrintedWorkbook(page)
 await dialog.getByRole('button',{name:'Print to PDF',exact:true}).click()
 await expect(dialog).toBeHidden()
 const pdfPage=await f.context.newPage()
 try{
  await pdfPage.setContent(await page.evaluate(()=>window.printedWorkbook.html))
  const pdfBytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:Uint8Array.from(pdfBytes)})
  try{
   const pdf=await task.promise
   assert.equal(pdf.numPages,1)
   const printedPage=await pdf.getPage(1)
   assert.deepEqual(printedPage.view,[0,0,14*72,8.5*72])
   const content=await printedPage.getTextContent()
   assert.deepEqual(content.items.map(item=>item.str).filter(value=>value.trim()).sort(),[header,'Ledger balance',footer].sort())
  }finally{await task.destroy()}
 }finally{await pdfPage.close()}
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
})

test('Web XLSX prints and exports a named PDF for the selected pages without saving the workbook',{timeout:120000},async t=>{
 const f=await fixture(t,{nodeEngine:true})
 const original=f.opened.file
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+original.fileId)
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await f.page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  sheet.getRange('A1').setValue('Draft revenue')
  sheet.getRange('A120').setValue('Audit120')
  sheet.getRange('B120').setValue(8)
  sheet.getRange('C120').setValue('=B120*2')
 })
 const lastRow=()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B120:C120').getValues()[0])
 await expect.poll(lastRow).toEqual([8,16])
 assert.equal(await f.page.evaluate(()=>{
  const workbook=window.__genofficeDebug.univerAPI.getActiveWorkbook()
  workbook.setActiveRange(workbook.getActiveSheet().getRange('B120'))
  return workbook.startEditing()
 }),true)
 await expect.poll(()=>f.page.evaluate(()=>document.activeElement?.isContentEditable)).toBe(true)
 await f.page.keyboard.press('ControlOrMeta+a')
 await f.page.keyboard.insertText('37.25')
 assert.deepEqual(await lastRow(),[8,16])
 const selection=await f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook()
  .getActiveSheet().getSelection().getActiveRangeList().map(range=>range.getA1Notation()))
 assert.deepEqual(selection,['B120'])

 await f.page.getByRole('button',{name:'File',exact:true}).click()
 const filePrint=f.page.getByRole('group',{name:'File',exact:true}).getByRole('button',{name:'Print',exact:true})
 await expect(filePrint).toBeEnabled()
 await filePrint.click()
 const dialog=f.page.getByRole('dialog',{name:'Print',exact:true})
 await expect(dialog).toBeVisible()
 const preview=dialog.frameLocator('iframe[title="Print"]')
 await expect(preview.getByText('37.25',{exact:true})).toHaveCount(1)
 await expect(preview.getByText('74.5',{exact:true})).toHaveCount(1)
 await dialog.getByRole('combobox',{name:'Print',exact:true}).selectOption('selection')
 await expect(preview.getByText('Audit120',{exact:true})).toHaveCount(0)
 await expect(preview.getByText('37.25',{exact:true})).toHaveCount(1)
 await expect(preview.getByText('74.5',{exact:true})).toHaveCount(0)
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(dialog).toBeHidden()
 await f.page.keyboard.press('ControlOrMeta+p')
 await expect(dialog).toBeVisible()
 const print=dialog.getByRole('button',{name:'Print',exact:true})
 const fileName=dialog.getByRole('textbox',{name:'File Name',exact:true})
 await expect(preview.getByText('Draft revenue',{exact:true})).toBeVisible()
 await expect(fileName).toHaveValue('acceptance',{timeout:5000})
 const previewPageCount=await preview.locator('.page').count()
 const auditPage=await preview.locator('.page').evaluateAll(pages=>pages.findIndex(page=>page.textContent.includes('Audit120'))+1)
 assert.ok(auditPage>1,'The audit marker must appear after the first rendered page')
 await expect(print).toBeEnabled()
 const pageIndicator=dialog.locator('.print-preview-bar > span').first()
 await dialog.getByRole('button',{name:'100%',exact:true}).focus()
 await f.page.keyboard.press('Tab')
 await expect(dialog.getByRole('region',{name:'Print',exact:true})).toBeFocused()
 for(const [key,number] of [['PageDown',2],['Home',1],['PageUp',1],['End',previewPageCount],['PageDown',previewPageCount]]){
  await f.page.keyboard.press(key)
  await expect(pageIndicator).toHaveText(`Page ${number} of ${previewPageCount}`)
  await expect(preview.locator('.page').nth(number-1)).toBeVisible()
 }
 await f.page.keyboard.press('Escape')
 await expect(dialog).toBeHidden()
 await f.page.keyboard.press('ControlOrMeta+p')
 await expect(preview.getByText('Draft revenue',{exact:true})).toBeVisible()
 await capturePrintedWorkbook(f.page)
 await print.click()
 await expect(dialog).toBeHidden()
 const printed=await f.page.evaluate(()=>window.printedWorkbook)
 assert.equal(printed?.title,'acceptance')
 assert.equal(printed.pages,previewPageCount)
 await f.page.keyboard.press('ControlOrMeta+p')
 await expect(preview.getByText('Draft revenue',{exact:true})).toBeVisible()
 await dialog.getByRole('combobox',{name:'Pages',exact:true}).selectOption('range')
 const from=dialog.getByRole('spinbutton',{name:'From',exact:true}),to=dialog.getByRole('spinbutton',{name:'To',exact:true})
 const fullWidth=String(auditPage).replace(/\d/g,digit=>String.fromCharCode(digit.charCodeAt(0)+0xfee0))
 await from.fill('')
 await expect(print).toBeDisabled()
 await from.fill('０')
 await expect(dialog.getByRole('button',{name:'Print to PDF',exact:true})).toBeDisabled()
 await from.fill(fullWidth)
 await to.fill(fullWidth)
 await from.press('ArrowDown')
 await expect(from).toHaveValue(String(auditPage-1))
 await from.press('ArrowUp')
 await expect(from).toHaveValue(String(auditPage))
 await expect(pageIndicator).toHaveText(`Page 1 of ${previewPageCount}`)
 await fileName.fill('Quarterly audit.pdf')
 await dialog.getByRole('button',{name:'Print to PDF',exact:true}).click()
 await expect(dialog).toBeHidden()
 const exported=await f.page.evaluate(()=>window.printedWorkbook)
 assert.equal(exported?.title,'Quarterly audit')
 assert.equal(exported.pages,1)
 const pdfPage=await f.context.newPage()
 try {
  await pdfPage.setContent(exported.html)
  const bytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:Uint8Array.from(bytes)})
  try {
   const pdf=await task.promise
   assert.equal(pdf.numPages,1)
   const content=await (await pdf.getPage(1)).getTextContent()
   assert.ok(content.items.some(item=>item.str==='Audit120'),JSON.stringify(content.items.map(item=>item.str)))
   assert.ok(content.items.some(item=>item.str==='37.25'))
   assert.ok(content.items.some(item=>item.str==='74.5'))
   assert.ok(content.items.every(item=>item.str!=='Draft revenue'))
  } finally {
   await task.destroy()
  }
 } finally {
  await pdfPage.close()
 }
 assert.equal((await f.files.openFile(f.alice.token,original.fileId)).file.revision,original.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,original.fileId,original.revision),f.original)
})

test('Node XLSX preserves existing cell notes when adding a note and saving in Chromium',{timeout:90000},async t=>{
 const f=await fixture(t,{nodeEngine:true})
 const request=sheetsSaveRequest('sheet-1',[])
 request.noteStates=[{sheetId:'sheet-1',notes:[{row:1,column:0,author:'Audit',text:'Existing note on A2'}]}]
 const plan=await f.planner(f.original,[{id:'sheet-1',name:'Acceptance'}],request)
 const zip=await JSZip.loadAsync(f.original)
 for(const path of plan.removedEntries)zip.remove(path)
 for(const parts of [plan.replaced,plan.added,plan.addedBinary])for(const [path,value] of parts)zip.file(path,value)
 const commentPart=zip.file(/^xl\/comments\d+\.xml$/)[0]
 const styledText='<r><rPr><b/></rPr><t xml:space="preserve">Existing note </t></r><r><t>on A2</t></r>'
 const seededComment=(await commentPart.async('string')).replace(/<t[^>]*>Existing note on A2<\/t>/,styledText)
 assert.ok(seededComment.includes(styledText))
 zip.file(commentPart.name,seededComment)
 const vmlPart=zip.file(/^xl\/drawings\/vmlDrawing\d+\.vml$/)[0]
 const geometry='width:152pt;height:77pt;z-index:1;visibility:visible'
 const seededVml=(await vmlPart.async('string')).replace('width:108pt;height:60pt;z-index:1;visibility:hidden',geometry)
 assert.ok(seededVml.includes(geometry))
 zip.file(vmlPart.name,seededVml)
 const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'notes.xlsx')
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 const notes=()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getNotes().map(note=>note.note))
 await expect.poll(notes).toEqual([expect.stringContaining('Existing note on A2')])
 await f.page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  sheet.getRange('A3').createOrUpdateNote({id:'note-a3',row:2,col:0,width:220,height:90,note:'New note on A3'})
 })
 await expect.poll(notes).toEqual(expect.arrayContaining(['New note on A3']))
 const downloaded=f.page.waitForEvent('download')
 await f.page.locator('.dyoffice-sheets-download').click()
 const after=await JSZip.loadAsync(await readFile(await (await downloaded).path()))
 const comments=await after.file(commentPart.name).async('string')
 assert.ok(comments.includes(styledText))
 assert.match(comments,/New note on A3/)
 assert.ok((await after.file(vmlPart.name).async('string')).includes(geometry))
 const head=await f.files.openFile(f.alice.token,file.fileId)
 assert.notEqual(head.file.revision,file.revision)
 await f.page.reload()
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await expect.poll(notes).toEqual(expect.arrayContaining([
  expect.stringContaining('Existing note on A2'),expect.stringContaining('New note on A3'),
 ]))
})

test('Node XLSX keeps password-protected ranges locked while saving allowed cells',{timeout:90000},async t=>{
 const f=await fixture(t,{nodeEngine:true})
 const zip=await JSZip.loadAsync(f.original)
 zip.file('xl/styles.xml','<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font/></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf applyProtection="1"><protection locked="0"/></xf></cellXfs></styleSheet>')
 const protection='<sheetProtection sheet="1"/><protectedRanges><protectedRange name="Open" sqref="C1"/><protectedRange name="Password" sqref="D1" password="CBEB"/></protectedRanges>'
 const sheetPath='xl/worksheets/sheet1.xml'
 zip.file(sheetPath,`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D1"/><sheetData><row r="1"><c r="A1"><v>12</v></c><c r="B1" s="1"><v>18</v></c><c r="C1"><v>24</v></c><c r="D1"><v>36</v></c></row></sheetData>${protection}</worksheet>`)
 const original=await zip.generateAsync({type:'nodebuffer'})
 const {file}=await importFile(f,f.alice.token,original,'protected.xlsx')
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+file.fileId)
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 const values=()=>f.page.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()
  return ['A1','B1','C1','D1'].map(cell=>sheet?.getRange(cell).getValue())
 })
 await expect.poll(values,{timeout:30000}).toEqual([12,18,24,36])
 const setValue=(cell,value)=>f.page.evaluate(({cell,value})=>{
  window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange(cell).setValue(value)
 },{cell,value})
 // Initial paint can precede completion of the full preload. Wait until the
 // guard can reliably evaluate the unlocked cell's loaded style.
 await expect.poll(async()=>{
  if((await values())[1]!==19)await setValue('B1',19)
  return (await values())[1]
 },{timeout:30000}).toBe(19)
 for(const cell of ['A1','D1']){
  await setValue(cell,99)
  await expect(f.page.locator('.status-bar .status-msg')).toContainText('protected sheet')
  assert.deepEqual(await values(),[12,19,24,36])
 }
 await setValue('C1',25)
 await expect.poll(values).toEqual([12,19,25,36])
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)

 const [download]=await Promise.all([
  f.page.waitForEvent('download'),f.page.locator('.dyoffice-sheets-download').click(),
 ])
 const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
 assert.notEqual(saved.revision,file.revision)
 const bytes=await readFile(await download.path())
 assert.deepEqual(bytes,await f.files.readFile(f.alice.token,file.fileId,saved.revision))
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 const reopened=await JSZip.loadAsync(bytes)
 assert.ok((await reopened.file(sheetPath).async('string')).includes(protection))
 await f.page.reload()
 await expect.poll(values,{timeout:30000}).toEqual([12,19,25,36])
})

for (const nodeEngine of [false,true]) for (const theme of ['light','dark']) test(`${nodeEngine?'Node XLSX':'native Sheets'} saves and downloads formulas and chart colors with the ${theme} UI theme`,{timeout:90000},async t=>{
 const f=await fixture(t,{nodeEngine})
 await f.preferences.update(f.alice.token,{theme})
 const response=await f.page.goto(f.origin+'/native-xlsx/?fileId='+f.opened.file.fileId)
 assert.equal(response.status(),200,'Native Sheets entry must exist and authorize the owned workbook')
 await expect(f.page.locator('html')).toHaveAttribute('data-theme',theme)
 await f.page.locator('#univer-container canvas').first().waitFor({timeout:45000})
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const saveDownload=f.page.locator('.dyoffice-sheets-download')
 await expect(saveDownload).toBeEnabled()
 await expect(f.page.locator('.dyoffice-sheets-state')).toHaveCount(0)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(12.5)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B2').getValue()),{timeout:30000}).toBe(25)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('F2').getValue()),{timeout:30000}).toBe(20)
 const formats=await f.page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  return ['B2','C2','D2','E2','F2'].map(address=>{const r=sheet.getRange(address);return {value:r.getCellDatas()[0]?.[0]?.v,display:r.getDisplayValue(),formula:r.getFormula()}})
 })
 assert.equal(formats[0].formula,'=A2*2')
 assert.equal(formats[1].value,45292);assert.match(formats[1].display,/2024|24/)
 assert.equal(formats[2].value,0.125);assert.equal(formats[2].display,'12.50%')
 assert.equal(formats[3].value,1234.567);assert.match(formats[3].display,/^1234\.57[ \u00a0]kg$/)
 assert.equal(formats[4].formula,'=SUM(Revenue)')
 const revision=await f.files.openFile(f.alice.token,f.opened.file.fileId)
 assert.equal(revision.file.revision,f.opened.file.revision,'Opening a workbook must not create a saved revision')
 await f.page.evaluate(()=>{window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(21.25)})
 // Save immediately: formula and chart synchronization belong to the save
 // pipeline, not an acceptance-test delay that hides stale cache races.
 const [download]=await Promise.all([f.page.waitForEvent('download'),saveDownload.click()])
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,f.opened.file.fileId)).file.revision,{timeout:30000}).not.toBe(f.opened.file.revision)
 const saved=await f.files.openFile(f.alice.token,f.opened.file.fileId)
 const bytes=await f.files.readFile(f.alice.token,saved.file.fileId,saved.file.revision)
 const downloadedBytes=await readFile(await download.path())
 assert.deepEqual(downloadedBytes,bytes)
 const before=await JSZip.loadAsync(f.original),after=await JSZip.loadAsync(downloadedBytes)
 assert.deepEqual(await before.file('customXml/t09-preserve.xml').async('nodebuffer'),await after.file('customXml/t09-preserve.xml').async('nodebuffer'))
 const savedXml=await after.file('xl/worksheets/sheet1.xml').async('string')
 assert.match(savedXml,/<v>21\.25<\/v>/)
 assert.match(savedXml,/<c[^>]*r="B2"[^>]*>[\s\S]*?<f[^>]*>A2\*2<\/f>[\s\S]*?<v>42\.5<\/v>/)
 assert.match(await after.file('xl/workbook.xml').async('string'),/name="Revenue"/)
 const savedChart=await after.file('xl/charts/chart1.xml').async('string')
 assert.match(savedChart,/<c:f>Acceptance!\$A\$2:\$A\$3<\/c:f>/)
 assert.match(savedChart,/<c:pt idx="0"><c:v>21\.25<\/c:v><\/c:pt>/)
 assert.match(savedChart,/<c:pt idx="1"><c:v>7\.5<\/c:v><\/c:pt>/)
 assert.match(savedChart,/<c:spPr><a:solidFill><a:srgbClr val="4472C4"\/>/)
 assert.deepEqual(await before.file('xl/drawings/drawing1.xml').async('nodebuffer'),await after.file('xl/drawings/drawing1.xml').async('nodebuffer'))
 assert.deepEqual(await f.files.readFile(f.alice.token,saved.file.fileId,f.opened.file.revision),f.original)
 await f.page.reload()
 await expect(f.page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect.poll(()=>f.page.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  return [sheet.getRange('A2').getValue(),sheet.getRange('B2').getFormula(),sheet.getRange('B2').getValue()]
 })).toEqual([21.25,'=A2*2',42.5])

})

test('lost commit response confirmation carries edits made while the real editor saved',{timeout:90000},async t=>{
 const f=await fixture(t)
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+f.opened.file.fileId)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(12.5)
 let reached,release,preparations=0
 const entered=new Promise(resolve=>{reached=resolve}),gate=new Promise(resolve=>{release=resolve})
 f.page.on('request',request=>{if(new URL(request.url()).pathname.endsWith('/sheets/uploads'))preparations++})
 await f.page.route('**/commits',async route=>{
  const response=await route.fetch()
  assert.equal(response.status(),200)
  reached();await gate
  await route.abort('failed')
 },{times:1})
 await f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(40))
 const save=f.page.locator('.qa-btn').first()
 await expect(save).toBeEnabled();await save.click()
 await entered
 // This edit is newer than the captured save snapshot and must remain dirty.
 await f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A3').setValue(17))
 release()
 const confirm=f.page.getByRole('button',{name:'Confirm save outcome',exact:true})
 await expect(confirm).toBeVisible({timeout:15000})
 await confirm.click()
 await expect(confirm).toBeHidden({timeout:15000})
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A3').getValue()),{timeout:15000}).toBe(17)
 await expect(save).toBeEnabled()
 assert.equal(preparations,1)
 const first=(await f.files.openFile(f.alice.token,f.opened.file.fileId)).file
 const firstZip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,first.fileId,first.revision))
 const firstXml=await firstZip.file('xl/worksheets/sheet1.xml').async('string')
 assert.match(firstXml,/<v>40<\/v>/);assert.doesNotMatch(firstXml,/<v>17<\/v>/)
 await save.click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,first.fileId)).file.revision,{timeout:15000}).not.toBe(first.revision)
 await f.page.reload()
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A3').getValue()),{timeout:30000}).toBe(17)
 assert.equal(preparations,2)
})

test('Name Manager edits a definition and preserves it through native save and reopen',{timeout:90000},async t=>{
 const f=await fixture(t),fileId=f.opened.file.fileId
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+fileId)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('F2').getValue()),{timeout:30000}).toBe(20)
 await f.page.getByRole('button',{name:'Formulas',exact:true}).click()
 await f.page.getByRole('button',{name:/Name Manager/}).click()
 const dialog=f.page.getByRole('dialog',{name:'Name Manager',exact:true})
 await expect(dialog).toBeVisible()
 await dialog.getByRole('cell',{name:'Revenue',exact:true}).click()
 await dialog.getByPlaceholder('=Sheet1!$A$1:$B$9').fill('=Acceptance!$A$2')
 await dialog.getByRole('button',{name:'Update',exact:true}).click()
 await dialog.getByRole('button',{name:'Close',exact:true}).click()
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('F2').getValue()),{timeout:15000}).toBe(12.5)
 const save=f.page.locator('.qa-btn').first();await expect(save).toBeEnabled();await save.click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,fileId)).file.revision,{timeout:15000}).not.toBe(f.opened.file.revision)
 const saved=(await f.files.openFile(f.alice.token,fileId)).file
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,fileId,saved.revision))
 assert.match(await zip.file('xl/workbook.xml').async('string'),/<definedName[^>]*name="Revenue"[^>]*>Acceptance!\$A\$2<\/definedName>/)
 await f.page.reload()
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('F2').getValue()),{timeout:30000}).toBe(12.5)
})

for(const nodeEngine of [false,true]) test(`${nodeEngine?'Node XLSX ':''}chart format pane edits title and persists it through native save`,{timeout:90000},async t=>{
 const f=await fixture(t,{nodeEngine}),fileId=f.opened.file.fileId
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+fileId)
 const chart=f.page.locator('.xlsx-chart').first();await expect(chart).toBeVisible({timeout:30000})
 await chart.click({button:'right',position:{x:30,y:30}})
 await f.page.getByText('Format Selection…',{exact:true}).click()
 const title=f.page.locator('.chart-format-pane input[type="text"]').first()
 await expect(title).toHaveValue('') // Fixture has an object name, but no chart title.
 await title.fill('Updated revenue');await title.press('Enter')
 const save=f.page.locator('.qa-btn').first();await expect(save).toBeEnabled();await save.click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,fileId)).file.revision,{timeout:15000}).not.toBe(f.opened.file.revision)
 const saved=(await f.files.openFile(f.alice.token,fileId)).file
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,fileId,saved.revision))
 assert.match(await zip.file('xl/charts/chart1.xml').async('string'),/Updated revenue/)
 await f.page.reload()
 await expect(f.page.locator('.xlsx-chart').first()).toContainText('Updated revenue',{timeout:30000})
})


test('one original tool batch is undone together and redo persists through native save',{timeout:90000},async t=>{
 const f=await fixture(t),id=f.opened.file.fileId
 await f.page.goto(f.origin+'/native-xlsx/?fileId='+id)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(12.5)
 const result=await f.page.evaluate(async()=>{
  const d=window.__genofficeDebug,s=d.univerAPI.getActiveWorkbook().getActiveSheet().getSheetId()
  return d.applyOps([{op:'set_cell',sheetId:s,address:'A2',value:100},{op:'set_cell',sheetId:s,address:'A3',value:200}])
 })
 assert.equal(result.ok,true)
 const values=()=>f.page.evaluate(()=>{const s=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet();return s ? [s.getRange('A2').getValue(),s.getRange('A3').getValue()] : null})
 await expect.poll(values).toEqual([100,200])
 await f.page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(values).toEqual([12.5,7.5])
 await f.page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(values).toEqual([100,200])
 await f.page.locator('.qa-btn').first().click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,id)).file.revision,{timeout:15000}).not.toBe(f.opened.file.revision)
 await f.page.reload()
 await expect.poll(values,{timeout:30000}).toEqual([100,200])
})


test('second browser editor is read only until explicit takeover and the former editor loses its CSV workbook copy option',{timeout:90000},async t=>{
 const f=await fixture(t),id=f.opened.file.fileId,url=f.origin+'/native-xlsx/?fileId='+id
 await f.page.goto(url)
 await expect.poll(()=>f.page.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(12.5)
 const second=await f.context.newPage();await second.addInitScript(()=>{window.__genofficeDebugHooks=true});await second.goto(url)
 // Lease authority errors and transient realtime information can coexist.
 // Select the semantic error role, never the first arbitrary notification.
 const secondAuthority = second.locator('.document-notification[role="alert"]')
 await expect(secondAuthority).toHaveCount(1,{timeout:30000})
 await expect(secondAuthority).toContainText('Read only',{timeout:30000})
 await expect(second.locator('.dyoffice-sheets-download')).toBeDisabled()
 await expect.poll(()=>second.evaluate(()=>window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getRange('A2').getValue()),{timeout:30000}).toBe(12.5)
 const stillReadOnly=await second.evaluate(async()=>{const r=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2');try{await r.setValue(77)}catch{}return r.getValue()})
 assert.equal(stillReadOnly,12.5,'readonly user command must not overwrite imported cells')
 const rejected=await second.evaluate(()=>{const d=window.__genofficeDebug,s=d.univerAPI.getActiveWorkbook().getActiveSheet().getSheetId();return d.applyOps([{op:'set_cell',sheetId:s,address:'A2',value:99}])})
 assert.equal(rejected.ok,false)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,f.opened.file.revision)
 await f.page.getByRole('button',{name:'Export active sheet as CSV',exact:true}).click()
 const exportDialog=f.page.getByRole('dialog',{name:'Export current sheet as CSV'})
 const workbookCopy=exportDialog.getByRole('button',{name:'Save as .xlsx',exact:true})
 await expect(workbookCopy).toBeVisible()
 await second.getByRole('button',{name:'Take over editing',exact:true}).click()
 await expect(second.locator('.dyoffice-sheets-download')).toBeEnabled()
 await second.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('A2').setValue(99))
 await expect(second.locator('.qa-btn').first()).toBeEnabled();await second.locator('.qa-btn').first().click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,id)).file.revision,{timeout:15000}).not.toBe(f.opened.file.revision)
 const formerAuthority = f.page.locator('.document-notification[role="alert"]')
 await expect(formerAuthority).toHaveCount(1,{timeout:20000})
 await expect(formerAuthority).toContainText('Editing permission expired',{timeout:20000})
 await expect(f.page.locator('.dyoffice-sheets-download')).toBeDisabled()
 await workbookCopy.click()
 await expect(f.page.locator('.status-msg')).toHaveText('Saving a workbook copy is no longer available.')
 await expect(exportDialog).toHaveCount(0)
 assert.deepEqual((await f.files.listFiles(f.alice.token)).files.map(file=>file.id),[id])
})
