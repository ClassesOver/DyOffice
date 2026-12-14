import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {expect} from '@playwright/test'
import {fileFixture} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'
import {buildLocalApp} from '../../server/src/app.ts'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'

test('a lost workbook creation reply refreshes Home and the generated workbook opens with its saved values',{timeout:90000},async t=>{
 const port=4298,origin='http://localhost:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 const gateway=fileURLToPath(new URL('../../dist-sheets-server/',import.meta.url))
 const sheets=await configuredSheetsRuntime({DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(gateway,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(gateway,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:officeBrowserAsset('sheets')},{enabled:true})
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
 await page.getByRole('treeitem',{name:/个人文件/}).first().click()
 const create=value=>page.evaluate(async value=>{
  try{return {name:await window.dyofficeCreateAiXlsx({title:'收入汇总',sheetName:'收入',content:'月份,金额\n五月,'+value})}}
  catch(error){return {error:error.message}}
 },value)
 let requests=0
 page.on('request',request=>{if(request.url().endsWith('/api/v1/ai/xlsx-documents')&&request.method()==='POST')requests++})
 await page.route('**/api/v1/ai/xlsx-documents',async route=>{
  const saved=await route.fetch()
  assert.equal(saved.status(),200)
  await route.abort()
 },{times:1})
 const lost=await create(42)
 assert.match(lost.error,/无法确认.*创建结果.*个人文件.*核对.*不要重复创建/)
 const row=page.locator('.recent-row').filter({has:page.getByText('收入汇总.xlsx',{exact:true})})
 await expect(row).toBeVisible()
 assert.equal(requests,1)
 await row.getByText('收入汇总.xlsx',{exact:true}).click()
 async function verifyOpen(name,value){
  await expect(page.getByRole('tab',{name,exact:true})).toHaveAttribute('aria-selected','true')
  const current=await f.files.listFiles(f.alice.token),file=current.files.find(item=>item.name===name)
  const html=page.frameLocator('iframe[data-document-id="'+file.id+'"]').locator('html')
  await expect.poll(()=>html.evaluate(()=>window.__genofficeDebug?.univerAPI?.getActiveWorkbook()?.getActiveSheet()?.getSheet()?.getCellRaw(1,1)?.v),{timeout:30000}).toBe(value)
 }
 await verifyOpen('收入汇总.xlsx',42)
 assert.deepEqual(await create(75),{name:'收入汇总-2.xlsx'})
 await verifyOpen('收入汇总-2.xlsx',75)
 assert.equal(requests,2)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,2)
 await page.getByRole('tab',{name:'首页',exact:true}).click()
 await page.route('**/api/v1/ai/csv-documents?*',async route=>{
  assert.equal((await route.fetch()).status(),200)
  await route.abort()
 },{times:1})
 const csvError=await page.evaluate(async()=>{
  try{await window.dyofficeCreateAiCsv({title:'收入明细',content:'金额\n18'});return ''}
  catch(error){return error.message}
 })
 assert.match(csvError,/无法确认 CSV 创建结果.*个人文件/)
 await expect(page.locator('.recent-row').getByText('收入明细.csv',{exact:true})).toBeVisible()
 const csv=(await f.files.listFiles(f.alice.token)).files.filter(file=>file.name==='收入明细.csv')
 assert.equal(csv.length,1)
 assert.equal((await f.files.readFile(f.alice.token,csv[0].id,csv[0].revision)).toString('utf8'),'\uFEFF金额\n18')
})
