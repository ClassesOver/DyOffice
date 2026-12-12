import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {expect} from '@playwright/test'
import JSZip from 'jszip'
import {buildLocalApp} from '../../server/src/app.ts'
import {buildSheetsGateway} from '../../server/sheets/build.mjs'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'

test('XLSX exports the current edit, rich text and booleans on the active sheet without saving the workbook',{timeout:120000},async t=>{
 const port=4293,origin='http://127.0.0.1:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'zh',autoSave:false})
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-sheets-csv-'))
 f.cleanup.push(()=>rm(directory,{recursive:true,force:true}))
 await buildSheetsGateway(join(directory,'gateway.mjs'))
 const runtime=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(directory,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(directory,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:process.env.DYOFFICE_TEST_SHEETS_DIST,
 },{enabled:true})
 f.cleanup.unshift(()=>runtime.close())
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 const append=async(path,tag,value)=>zip.file(path,(await zip.file(path).async('string')).replace(tag,value+tag))
 await append('xl/workbook.xml','</sheets>','<sheet name="本月数据" sheetId="2" r:id="rIdCSV"/>')
 await append('xl/_rels/workbook.xml.rels','</Relationships>','<Relationship Id="rIdCSV" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>')
 await append('[Content_Types].xml','</Types>','<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
 zip.file('xl/worksheets/sheet2.xml',`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B6"/><sheetData>
  <row r="1"><c r="A1" t="inlineStr"><is><t>项目,名称</t></is></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row>
  <row r="2"><c r="A2" t="inlineStr"><is><t>收入"甲"</t></is></c><c r="B2"><f>20+22</f><v>42</v></c></row>
  <row r="3"><c r="A3" t="inlineStr"><is><r><rPr><b/></rPr><t>加粗</t></r><r><t>项目</t></r></is></c>
   <c r="B3" t="inlineStr"><is><t xml:space="preserve">第一行&#10;第二行&#10;</t></is></c></row>
  <row r="4"><c r="A4" t="inlineStr"><is><t>上行&#10;"下行"</t></is></c>
   <c r="B4" t="str"><f>"金额"&amp;CHAR(10)&amp;"总计"</f><v>金额&#10;总计</v></c></row>
   <row r="5"><c r="A5"><v>1</v></c><c r="B5" t="b"><f>A5=1</f><v>1</v></c></row>
   <row r="6"><c r="A6" t="b"><v>0</v></c><c r="B6" t="b"><v>1</v></c></row>
  </sheetData></worksheet>`)
 const original=await zip.generateAsync({type:'nodebuffer'})
 const initial=(await importFile(f,f.alice.token,original,'销售.xlsx')).file
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,codingHarnesses:false,localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),...runtime})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const context=await browser.newContext()
 const page=await context.newPage(),errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 await page.addInitScript(()=>{window.__genofficeDebugHooks=true})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/#/file/'+initial.fileId)
 const editor=page.frameLocator(`iframe[data-document-id="${initial.fileId}"]`)
 await expect(editor.locator('#univer-container canvas').first()).toBeVisible({timeout:30000})
 await expect(editor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const tab=page.getByRole('tab',{name:'销售.xlsx',exact:true})
 await tab.dblclick()
 const rename=page.locator('.tab-rename-input')
 await rename.fill('销售修订')
 await rename.press('Enter')
 await expect(page.getByRole('tab',{name:'销售修订.xlsx',exact:true})).toBeVisible()
 const activeSheet=editor.getByRole('tab',{name:'本月数据',exact:true})
 await expect(async()=>{
  await activeSheet.click()
  await expect(activeSheet).toHaveAttribute('aria-selected','true',{timeout:1500})
 }).toPass({timeout:15000})
 async function openExport(){
  await editor.getByRole('button',{name:'文件',exact:true}).click()
  const button=editor.getByRole('group',{name:'文件',exact:true}).getByRole('button',{name:'导出当前工作表为 CSV',exact:true})
  await expect(button).toBeEnabled()
  await button.click()
 }
 const canvas=editor.locator('canvas[id^="univer-sheet-main-canvas"]').first()
 await expect.poll(()=>canvas.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  return [sheet.getSheetName(),sheet.getRange('A2').getValue()]
 })).toEqual(['本月数据','收入"甲"'])
 const position=await canvas.evaluate(()=>{
  const sheet=window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet()
  const rect=sheet.getRange('A2').getCellRect()
  return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}
 })
 await canvas.dblclick({position})
 await expect.poll(()=>canvas.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().isCellEditing() &&
  document.activeElement?.isContentEditable)).toBe(true)
 await page.keyboard.press('End')
 await page.keyboard.type('new')
 await openExport()
 const warning=editor.getByRole('dialog').filter({hasText:'CSV 不保留格式'})
 await expect(warning).toContainText('仅导出当前工作表（本月数据）')
 await expect(warning).toContainText('公式将导出为计算后的数值')
 await expect(warning.getByRole('button',{name:'另存为 .xlsx',exact:true})).toBeVisible()
 const filename=warning.getByRole('textbox',{name:'文件名',exact:true})
 await expect(filename).toHaveValue('销售修订.csv',{timeout:5000})
 const downloadCsv=()=>Promise.all([page.waitForEvent('download',{timeout:20000}),warning.getByRole('button',{name:'下载 CSV',exact:true}).click()]).then(([download])=>download)
 const suggested=await downloadCsv()
 assert.equal(suggested.suggestedFilename(),'销售修订.csv')
 await openExport()
 const customStem='本'.repeat(82)+'🧾'
 await filename.fill('.'.repeat(252)+customStem+'月份.CSV')
 const saved=await downloadCsv()
 assert.equal(saved.suggestedFilename(),customStem+'.csv')
 const savedPath=join(directory,saved.suggestedFilename())
 await saved.saveAs(savedPath)
 const bytes=await readFile(savedPath)
 const expected='\uFEFF"项目,名称",数量\r\n"收入""甲""new",42\r\n加粗项目,"第一行\n第二行\n"\r\n"上行\n""下行""","金额\n总计"\r\n1,TRUE\r\nFALSE,TRUE\r\n'
 assert.deepEqual(bytes,Buffer.from(expected))
 assert.deepEqual(await readFile(await suggested.path()),bytes)
 await editor.locator('body').evaluate(()=>{
  window.showSaveFilePicker=async({suggestedName})=>{
   const dir=await navigator.storage.getDirectory()
   return dir.getFileHandle(suggestedName,{create:true})
  }
 })
 await openExport()
 await filename.fill('CON.history.CSV')
 await warning.getByRole('button',{name:'另存为 CSV…',exact:true}).click()
 await expect.poll(()=>editor.locator('body').evaluate(async()=>{
  const dir=await navigator.storage.getDirectory()
  try{
   const handle=await dir.getFileHandle('_CON.history.csv')
   return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()))
  }catch(error){if(error.name==='NotFoundError')return [];throw error}
 })).toEqual(Array.from(bytes))
 const copy=(await importFile(f,f.alice.token,bytes,saved.suggestedFilename())).file
 await page.goto(origin+'/native-xlsx/?fileId='+copy.fileId)
 await expect.poll(()=>page.evaluate(()=>{
  const sheet=window.__genofficeDebug?.univerAPI.getActiveWorkbook()?.getActiveSheet()?.getSheet()
  if(!sheet)return null
  return [[2,0],[2,1],[3,0],[3,1]].map(([r,c])=>{
   const cell=sheet.getCellRaw(r,c)
   return cell?.v??cell?.p?.body?.dataStream?.replace(/\r\n$/,'').replace(/\r/g,'\n')
  })
 }),{timeout:30000}).toEqual(['加粗项目','第一行\n第二行\n','上行\n"下行"','金额\n总计'])
 await page.evaluate(()=>window.__genofficeDebug.univerAPI.getActiveWorkbook().getActiveSheet().getRange('B2').setValue(73))
 await page.keyboard.press('ControlOrMeta+s')
 await page.locator('dialog.web-csv-export-dialog').getByRole('button',{name:'继续保存为 CSV',exact:true}).click()
 const revision=async()=>(await f.files.openFile(f.alice.token,copy.fileId)).file.revision
 await expect.poll(revision,{timeout:30000}).not.toBe(copy.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,copy.fileId,await revision()),Buffer.from(expected.replace(',42\r\n',',73\r\n')))
 assert.deepEqual(await f.files.readFile(f.alice.token,copy.fileId,copy.revision),bytes)
 assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,initial.fileId,initial.revision),original)
 assert.deepEqual(errors,[])
})
