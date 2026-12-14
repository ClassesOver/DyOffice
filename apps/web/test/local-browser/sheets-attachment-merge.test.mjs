import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Readable} from 'node:stream'
import {createServer} from 'node:http'
import {expect} from '@playwright/test'
import JSZip from 'jszip'
import {buildLocalApp} from '../../server/src/app.ts'
import {createGlobalConfigService} from '../../server/src/modules/admin/service.ts'
import {buildSheetsGateway} from '../../server/sheets/build.mjs'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {launchTestBrowser,recordVerifiedOfficeEffect} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {mockProviderNetwork} from '../helpers/provider-network.mjs'

const liveConfig=process.env.DYOFFICE_LIVE_SHEETS_MERGE_CONFIG
const sheetsDirectory=process.env.DYOFFICE_TEST_SHEETS_DIST
for(const legacy of [true,false])test(legacy?'browser assistant merges BIFF XLS, truncated XLSX and truncated CSV and reopens every sheet':'real XLSX assistant merges original bytes of a truncated attachment and reopens all rows',{skip:legacy?!sheetsDirectory:!liveConfig,timeout:180000},async t=>{
 const server=createServer()
 t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve))})
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
 const origin=`http://127.0.0.1:${server.address().port}`,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'zh',autoSave:false})
 const keyring={activeKeyId:'merge-test',keys:{'merge-test':new Uint8Array(32).fill(65)}}
 const entry=legacy
  ?{id:'fixture',kind:'chat',providerId:'openai',label:'Fixture',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',apiKey:'fixture-key',enabled:true}
  :JSON.parse(await readFile(liveConfig,'utf8')).entry
 assert.ok(entry?.enabled&&entry?.apiKey&&entry?.kind==='chat','Enabled test model configuration required')
 await createGlobalConfigService({transactions:f.transactions,keyring}).saveGlobalConfig(f.adminSigned.token,0,{upserts:[entry],defaults:{chat:entry.id}})
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-sheets-browser-merge-'))
 f.cleanup.push(()=>rm(directory,{recursive:true,force:true}))
 await buildSheetsGateway(join(directory,'gateway.mjs'))
 const runtime=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(directory,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(directory,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:process.env.DYOFFICE_TEST_SHEETS_DIST,
 },{enabled:true})
 f.cleanup.unshift(()=>runtime.close())
 const base=await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url))
 const source=await JSZip.loadAsync(base),marker='FINAL-ROW-40-COMPLETE-ORIGINAL-XLSX'
 const values=Array.from({length:40},(_,i)=>`row-${i+1}:`+'x'.repeat(29900)+(i===39?marker:''))
 source.file('xl/worksheets/sheet1.xml',`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:A40"/><sheetData>${values.map((value,i)=>`<row r="${i+1}"><c r="A${i+1}" t="inlineStr"><is><t>${value}</t></is></c></row>`).join('')}</sheetData></worksheet>`)
 const attachment=await source.generateAsync({type:'nodebuffer',compression:'DEFLATE'})
 const initial=(await importFile(f,f.alice.token,base,'target.xlsx')).file
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,codingHarnesses:false,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),globalConfigKeyring:keyring,providerGateway:{mode:'shared'},...runtime})
 f.cleanup.unshift(()=>app.close())
 await app.ready()
 server.on('request',app.routing)
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-xlsx/?fileId='+initial.fileId)
 await expect(page.locator('#univer-container canvas').first()).toBeVisible({timeout:30000})
 const rail=page.locator('.expand-copilot')
 if(await rail.isVisible())await rail.click()
 const assistant=page.locator('.copilot:not(.collapsed)'),composer=assistant.locator('textarea')
 await expect(composer).toBeVisible({timeout:30000})
 if(legacy){
  const provider=mockProviderNetwork(t,()=>{
   const {tools,messages}=JSON.parse(provider.wire.toString())
   const tool=tools?.find(tool=>tool.function.name==='merge_attached_workbooks')
   if(tool)assert.match(tool.function.description,/\bxls\b/)
   const result=messages.findLast(message=>message.role==='tool')
   if(result)assert.match(JSON.parse(result.content).output,/Merged 3 sheets from 3 files/)
   const delta=!tool?{content:'office'}:result?{content:'All attachments were merged.'}:{tool_calls:[{index:0,id:'import_xls',type:'function',function:{name:'merge_attached_workbooks',arguments:'{}'}}]}
   return Readable.from([Buffer.from('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n')])
  })
 }
 const attach=async(name,mimeType,buffer)=>{
  await assistant.locator('.ai-plus-btn').click()
  const chooser=page.waitForEvent('filechooser')
  await assistant.getByRole('menuitem',{name:'添加文件',exact:true}).click()
  const parsed=page.waitForResponse(response=>{const url=new URL(response.url());return url.pathname==='/api/v1/ai/attachments/parse'&&url.searchParams.get('name')===name})
  await (await chooser).setFiles({name,mimeType,buffer})
  const result=await (await parsed).json()
  await expect(assistant.locator('.ai-attachments').getByText(name,{exact:true})).toBeVisible()
  return result
 }
 const result=await attach('large-source.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',attachment)
 assert.ok(result.ok&&result.truncated&&result.text.length===1_000_000&&!result.text.includes(marker))
 if(legacy){
  const original=await readFile(new URL('../../../../apps/sheets/native/xlsx-engine/tests/fixtures/cell-styles.xls',import.meta.url))
  const result=await attach('legacy.xls','application/vnd.ms-excel',original)
  assert.ok(result.ok&&!result.truncated&&result.text.includes('Chair'))
  const csvMarker='COMPLETE-CSV-FINAL-ROW'
  const csv=Buffer.from(values.map((value,i)=>i===39?csvMarker:value).join('\n'))
  const parsed=await attach('large-table.csv','text/csv',csv)
  assert.ok(parsed.ok&&parsed.truncated&&!parsed.text.includes(csvMarker))
 }
 const mergeOpened=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/sheets/merge-sources/open'))
 await composer.fill('请用 merge_attached_workbooks 将附件的全部工作表原样合并到当前工作簿，然后简短汇报。请勿改写数据、创建其他文件或保存。')
 await assistant.getByRole('button',{name:'发送',exact:true}).click()
 assert.equal((await mergeOpened).status(),200)
 const save=page.getByRole('button',{name:/^保存（(?:Ctrl\+S|⌘S)）$/})
 await expect(save).toBeEnabled({timeout:30000})
 await expect(assistant.locator('.ai-msg-streaming')).toHaveCount(0,{timeout:60000})
 await expect(assistant.locator('.ai-msg-error')).toHaveCount(0)
 await expect(page.getByRole('tab',{name:'Acceptance',exact:true})).toHaveAttribute('aria-selected','true')
 if(legacy)await expect(assistant.getByText('All attachments were merged.',{exact:true})).toBeVisible()
 const head=async()=>(await f.files.openFile(f.alice.token,initial.fileId)).file.revision
 assert.equal(await head(),initial.revision)
 await save.click()
 await expect.poll(head,{timeout:30000}).not.toBe(initial.revision)
 const revision=await head()
 await expect(save).toBeDisabled({timeout:30000})
 const output=await f.files.readFile(f.alice.token,initial.fileId,revision)
 const before=await runtime.sheetsNative.inspect(base),after=await runtime.sheetsNative.inspect(output)
 const imported=after.sheets.filter(sheet=>!before.sheets.some(old=>old.name===sheet.name))
 assert.equal(imported.length,legacy?3:1)
 const reopened=await runtime.sheetsNative.readRange(output,imported[0].name,{startRow:0,endRow:39,startColumn:0,endColumn:0})
 const cells=[...reopened.cells].sort((a,b)=>a.row-b.row)
 assert.equal(cells.length,40)
 assert.ok(cells.every((cell,i)=>cell.value===values[i]),'all 40 saved cells must match the source')
 if(legacy){
  const reopened=await runtime.sheetsNative.readRange(output,imported[1].name,{startRow:2,endRow:2,startColumn:0,endColumn:2})
  assert.deepEqual(reopened.cells.map(cell=>cell.value),['Chair',6,200.5])
  assert.ok(reopened.cells.every(cell=>!cell.formula))
  const csv=await runtime.sheetsNative.readRange(output,imported[2].name,{startRow:39,endRow:39,startColumn:0,endColumn:0})
  assert.deepEqual(csv.cells.map(cell=>cell.value),['COMPLETE-CSV-FINAL-ROW'])
 }
 await page.reload()
 for(const sheet of imported)await expect(page.getByRole('tab',{name:sheet.name,exact:true})).toBeVisible({timeout:30000})
 assert.deepEqual(await f.files.readFile(f.alice.token,initial.fileId,initial.revision),base)
 recordVerifiedOfficeEffect('xlsx','merge_attached_workbooks')
})

test('browser Data ribbon merges local and workspace workbooks and reopens their values',{skip:!sheetsDirectory,timeout:240000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-sheets-ribbon-merge-'))
 f.cleanup.push(()=>rm(directory,{recursive:true,force:true}))
 await buildSheetsGateway(join(directory,'gateway.mjs'))
 const wasiRunner=process.env.DYOFFICE_TEST_XLSX_WASI_REFRESH_RUNNER
 const runtime=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(directory,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(directory,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:sheetsDirectory,DYOFFICE_XLSX_WASI_REFRESH_RUNNER:wasiRunner,
 },{enabled:true})
 f.cleanup.unshift(()=>runtime.close())
 const sheetStem='表'.repeat(26)
 const sheetName=sheetStem+'📊汇总'
 const workbook=await JSZip.loadAsync(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 const workbookXml=await workbook.file('xl/workbook.xml').async('string')
 workbook.file('xl/workbook.xml',workbookXml.replaceAll('Acceptance',sheetName))
 const base=await workbook.generateAsync({type:'nodebuffer'})
 const initial=(await importFile(f,f.alice.token,base,'target.xlsx')).file
 const {macroWorkbook}=await import('../helpers/xlsm.mjs')
 const macroZip=await JSZip.loadAsync(await macroWorkbook(base))
 macroZip.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><tabColor rgb="FF385EA8"/></sheetPr><dimension ref="A1:B2"/><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane xSplit="27" ySplit="1" topLeftCell="AB2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="14" customWidth="1"/><col min="2" max="2" width="19" customWidth="1" hidden="1"/></cols><sheetData><row r="2" ht="30" customHeight="1" hidden="1"><c r="A2" t="inlineStr"><is><t>Macro source</t></is></c><c r="B2"><f>40+3</f><v>43</v></c></row></sheetData></worksheet>')
 const sources=[
  {name:'z-ledger.xlsm',format:'xlsm',bytes:await macroZip.generateAsync({type:'nodebuffer'})},
  {name:'a-workspace.csv',format:'csv',bytes:Buffer.from('Label,Total\nWorkspace source,44\n')},
 ]
 for(const source of sources)source.file=(await importFile(f,f.alice.token,source.bytes,source.name)).file
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,...runtime})
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/native-xlsx/?fileId='+initial.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 await expect(page.locator('#univer-container canvas').first()).toBeVisible({timeout:30000})
 await page.getByRole('button',{name:'Data',exact:true}).click()
 const merge=page.getByRole('button',{name:'Merge Workbooks',exact:true})
 const picker=page.getByRole('dialog',{name:'Select workbooks to merge',exact:true})
 await merge.click()
 await expect(picker).toBeVisible({timeout:5000})
 const files=picker.getByRole('listbox',{name:'Workspace files',exact:true})
 const chosenFiles=picker.getByRole('list',{name:'Merge order',exact:true}).getByRole('listitem')
 const pickLocal=async()=> (await Promise.all([
  page.waitForEvent('filechooser'),
  picker.getByRole('button',{name:'Choose local files…',exact:true}).click(),
 ]))[0]
 const badBatch=await pickLocal()
 await badBatch.setFiles([
  {name:'first.csv',mimeType:'text/csv',buffer:Buffer.from('Name\nOriginal\n')},
  {name:'damaged.xlsx',mimeType:'application/octet-stream',buffer:Buffer.from('invalid workbook bytes')},
 ])
 const closed=page.waitForResponse(response=>response.url().endsWith('/merge-sources/close') && response.status()===200)
 await picker.getByRole('button',{name:'Use selected files',exact:true}).click()
 await closed
 await expect(page.locator('.workbook-status')).toContainText('damaged.xlsx')
 await expect(page.locator('.ribbon-tabs .qa-btn').first()).toBeDisabled()
 assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
 // Save a cell in place so Undo and the change tracker retain the acknowledged journal.
 const head=async()=>(await f.files.openFile(f.alice.token,initial.fileId)).file.revision
 const save=page.locator('.ribbon-tabs .qa-btn').first()
 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('C8').setValue('Saved before rollback'))
 await save.click()
 await expect.poll(head,{timeout:30000}).not.toBe(initial.revision)
 const savedRevision=await head()
 await expect(save).toBeDisabled()
 // Fail the second source after the first sheet's cells have reached the editor.
 // The successful retry below saves and reopens the workbook and counts all added tabs.
 await merge.click()
 const interrupted=await pickLocal()
 await interrupted.setFiles(['first','second'].map(name=>({
  name:name+'.csv',mimeType:'text/csv',buffer:Buffer.from('Name\n'+name+'\n'),
 })))
 const rangeRoute='**/sheets/merge-sources/range'
 let rangeReads=0
 await page.route(rangeRoute,route=>++rangeReads===2
  ? route.fulfill({status:503,contentType:'application/json',body:'{}'})
  : route.continue())
 const sourceClosed=page.waitForResponse(response=>response.url().endsWith('/merge-sources/close') && response.status()===200)
 await picker.getByRole('button',{name:'Use selected files',exact:true}).click()
 await sourceClosed
 assert.equal(rangeReads,2)
 await page.unroute(rangeRoute)
 await expect(save).toBeDisabled()
 assert.equal(await head(),savedRevision)
 await merge.click()
 for(const [index,source] of sources.entries()){
  await picker.getByRole('combobox',{name:'File type',exact:true}).selectOption(source.format)
  await picker.getByRole('searchbox',{name:'Search files',exact:true}).fill(source.name)
  await expect(files.getByRole('option',{name:source.name,exact:true})).toHaveCount(1)
  await files.selectOption(source.file.fileId)
  await picker.getByRole('button',{name:'Add selected file',exact:true}).click()
  if(index===0){
   const overflow=await pickLocal()
   await overflow.setFiles(Array.from({length:8},(_,i)=>({name:`overflow-${i}.csv`,mimeType:'text/csv',buffer:Buffer.from('Name\nExtra\n')})))
   await expect(picker.getByText('Choose up to 8 files.',{exact:true})).toBeVisible()
   await expect(chosenFiles).toHaveCount(1)
   const chooser=await pickLocal()
   assert.equal(chooser.isMultiple(),true)
   const accept=(await chooser.element().getAttribute('accept')).split(',')
   for(const ext of ['.ods','.ots'])assert.equal(accept.includes(ext),!!wasiRunner)
   await chooser.setFiles({name:'local.csv',mimeType:'text/csv',buffer:Buffer.from('Label,Total\nParity,42\n')})
  }
 }
 await expect(chosenFiles).toHaveText([/^z-ledger\.xlsm/, /^Local \/ local\.csv/, /^a-workspace\.csv/])
 const moveLocalUp=picker.getByRole('button',{name:'Move Local / local.csv up',exact:true})
 await moveLocalUp.focus()
 await page.keyboard.press('Enter')
 await expect(moveLocalUp).toBeDisabled()
 await expect(picker.getByRole('button',{name:'Move Local / local.csv down',exact:true})).toBeFocused()
 await picker.getByRole('button',{name:'Move a-workspace.csv up',exact:true}).click()
 await expect(chosenFiles).toHaveText([/^Local \/ local\.csv/, /^a-workspace\.csv/, /^z-ledger\.xlsm/])
 if(wasiRunner){
  const ods=await readFile(new URL('../../../sheets/native/xlsx-engine/tests/fixtures/cross-sheet-references.ods',import.meta.url))
  const mimeType='application/vnd.oasis.opendocument.spreadsheet'
  const template=await JSZip.loadAsync(ods)
  template.file('mimetype',mimeType+'-template')
  const manifest=await template.file('META-INF/manifest.xml').async('string')
  template.file('META-INF/manifest.xml',manifest.replace(mimeType,mimeType+'-template'))
  const localChooser=await pickLocal()
  await localChooser.setFiles([
   {name:'budget.ods',mimeType,buffer:ods},
   {name:'template.ots',mimeType:mimeType+'-template',buffer:await template.generateAsync({type:'nodebuffer'})},
  ])
 }
 await picker.getByRole('button',{name:'Use selected files',exact:true}).click()
 await expect(page.locator('.workbook-status')).toContainText(wasiRunner?/merged.*from 5 files/i:/merged.*from 3 files/i,{timeout:wasiRunner?90000:25000})
 assert.equal(await head(),savedRevision)
 await save.click()
 await expect.poll(head,{timeout:30000}).not.toBe(savedRevision)
 const saved=await f.files.readFile(f.alice.token,initial.fileId,await head())
 assert.equal((await JSZip.loadAsync(saved)).file('xl/vbaProject.bin'),null)
 const before=await runtime.sheetsNative.inspect(base),after=await runtime.sheetsNative.inspect(saved)
 const cell=await runtime.sheetsNative.readRange(saved,sheetName,{startRow:7,endRow:7,startColumn:2,endColumn:2})
 assert.equal(cell.cells[0]?.value,'Saved before rollback')
 const imported=after.sheets.filter(sheet=>!before.sheets.some(old=>old.name===sheet.name))
 assert.equal(imported.length,wasiRunner?11:3)
 if(wasiRunner){
  const names=['Probe','Other','My Sheet','Data']
  assert.deepEqual(imported.slice(3).map(sheet=>sheet.name),[...names,...names.map(name=>name+' (2)')])
  for(const sheet of ['Probe','Probe (2)']){
   const range=await runtime.sheetsNative.readRange(saved,sheet,{startRow:0,endRow:0,startColumn:2,endColumn:2})
   assert.deepEqual(range.cells.map(cell=>cell.value),[200])
   assert.ok(range.cells.every(cell=>!cell.formula))
  }
 }
 assert.equal(imported[2].name,sheetStem+' (2)')
 assert.deepEqual(imported.slice(0,3).map(sheet=>sheet.tabColor),[null,null,'#385EA8'])
 assert.deepEqual(imported[2].freeze,{frozenRows:1,frozenColumns:27})
 assert.equal(imported[2].showGridLines,false)
 assert.equal(imported[0].freeze,null)
 assert.equal(imported[0].showGridLines,true)
 const visibleColumn=imported[2].columnWidths.find(col=>col.startColumn===0)
 assert.ok(visibleColumn && !visibleColumn.hidden && Math.abs(visibleColumn.width-14)<1,'the first column keeps its visible width')
 const hiddenColumn=imported[2].columnWidths.find(col=>col.startColumn<=1 && col.endColumn>=1)
 assert.equal(hiddenColumn?.hidden,true,'the source column must stay hidden')
 assert.ok(Math.abs(hiddenColumn.width-19)<1,'unhiding restores the source column width')
 const hiddenRow=(await runtime.sheetsNative.readRange(saved,imported[2].name,{startRow:1,endRow:1,startColumn:0,endColumn:1})).rows.find(row=>row.row===1)
 assert.equal(hiddenRow?.hidden,true,'the source row must stay hidden')
 assert.equal(hiddenRow.height,30)
 for (const [index,values] of [['Parity',42],['Workspace source',44],['Macro source',43]].entries()){
  const range=await runtime.sheetsNative.readRange(saved,imported[index].name,{startRow:1,endRow:1,startColumn:0,endColumn:1})
  assert.deepEqual(range.cells.map(cell=>cell.value),values)
  assert.ok(range.cells.every(cell=>!cell.formula))
 }
 for(const {file,bytes} of sources){
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),bytes)
 }
 await page.reload()
 for(const sheet of imported)await expect(page.getByRole('tab',{name:sheet.name,exact:true})).toBeVisible({timeout:30000})
 await expect(page.getByRole('tab',{name:imported[2].name,exact:true})).toHaveCSS('background-color','rgb(56, 94, 168)')
 // Move an imported tab, undo back to the saved order, then redo and persist it.
 const mergedRevision=await head()
 const moved=imported.at(-1).name
 assert.equal(await page.evaluate(name=>{
  const api=window.__genofficeDebug.univerAPI,book=api.getActiveWorkbook()
  return api.executeCommand('sheet.command.set-worksheet-order',{unitId:book.getId(),subUnitId:book.getSheetByName(name).getSheetId(),order:0})
 },moved),true)
 await expect(save).toBeEnabled()
 assert.equal(await page.evaluate(()=>window.__genofficeDebug.univerAPI.undo()),true)
 await expect(save).toBeDisabled()
 assert.equal(await head(),mergedRevision)
 assert.equal(await page.evaluate(()=>window.__genofficeDebug.univerAPI.redo()),true)
 await expect(save).toBeEnabled()
 // Copy an imported tab with pending view settings, then edit the source again.
 const copyName='Quarterly archive'
 await page.evaluate(async({sourceName,copyName})=>{
  const api=window.__genofficeDebug.univerAPI,book=api.getActiveWorkbook()
  const source=book.getSheetByName(sourceName),ids=new Set(book.getSheets().map(sheet=>sheet.getSheetId()))
  source.setFrozenRows(2).setHiddenGridlines(true)
  if(!await api.executeCommand('sheet.command.copy-sheet',{unitId:book.getId(),subUnitId:source.getSheetId()}))throw new Error('copy failed')
  const copy=book.getSheets().find(sheet=>!ids.has(sheet.getSheetId()))
  copy.setName(copyName)
  await api.executeCommand('sheet.command.set-worksheet-order',{unitId:book.getId(),subUnitId:copy.getSheetId(),order:book.getSheets().length-1})
  source.setFrozenRows(1).setHiddenGridlines(false)
 },{sourceName:imported[0].name,copyName})
 await save.click()
 await expect.poll(head,{timeout:30000}).not.toBe(mergedRevision)
 const finalBytes=await f.files.readFile(f.alice.token,initial.fileId,await head())
 const reordered=await runtime.sheetsNative.inspect(finalBytes)
 assert.deepEqual(reordered.sheets.map(sheet=>sheet.name),[moved,...after.sheets.filter(sheet=>sheet.name!==moved).map(sheet=>sheet.name),copyName])
 const originalTab=reordered.sheets.find(sheet=>sheet.name===imported[0].name),copyTab=reordered.sheets.at(-1)
 assert.equal(originalTab.freeze.frozenRows,1)
 assert.equal(originalTab.showGridLines,true)
 assert.equal(copyTab.freeze?.frozenRows,2)
 assert.equal(copyTab.showGridLines,false)
 const copied=await runtime.sheetsNative.readRange(finalBytes,copyName,{startRow:1,endRow:1,startColumn:0,endColumn:1})
 assert.deepEqual(copied.cells.map(cell=>cell.value),['Parity',42])
})
