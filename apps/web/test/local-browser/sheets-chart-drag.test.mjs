import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {buildSheetsGateway} from '../../server/sheets/build.mjs'
import {configuredSheetsRuntime} from '../../server/src/modules/sheets/runtime.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'

test('XLSX chart drag persists its drop position across save and reopen',{timeout:120000},async t=>{
 const port=4297,origin='http://127.0.0.1:'+port
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'zh',autoSave:false})
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-sheets-chart-'))
 f.cleanup.push(()=>rm(directory,{recursive:true,force:true}))
 await buildSheetsGateway(join(directory,'gateway.mjs'))
 const runtime=await configuredSheetsRuntime({
  DYOFFICE_AUTH_MODE:'local',DYOFFICE_SANDBOX_MODE:'subprocess',DYOFFICE_DEPLOYMENT_ID:f.deploymentId,
  DYOFFICE_XLSX_NODE_ENGINE:join(directory,'xlsx-node-engine.mjs'),DYOFFICE_XLSX_GATEWAY_RUNNER:join(directory,'gateway-process.mjs'),
  DYOFFICE_NATIVE_XLSX_DIRECTORY:process.env.DYOFFICE_TEST_SHEETS_DIST,
 },{enabled:true})
 f.cleanup.unshift(()=>runtime.close())
 const original=await readFile(new URL('../fixtures/sheets/acceptance-chart-compatible.xlsx',import.meta.url))
 const initial=(await importFile(f,f.alice.token,original,'销售.xlsx')).file
 const app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,codingHarnesses:false,localShellDirectory:fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),...runtime})
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const browser=await launchTestBrowser()
 f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage(),errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/native-xlsx/?fileId='+initial.fileId)
 await expect(page.locator('#univer-container canvas').first()).toBeVisible({timeout:30000})
 const chart=page.locator('.shape-editable').filter({has:page.locator('.xlsx-chart')}).first()
 await expect(chart).toBeVisible({timeout:30000})
 const frame=()=>chart.boundingBox()
 const before=await frame()
 const dx=48,dy=24
 await page.mouse.move(before.x+24,before.y+20)
 await page.mouse.down()
 await page.mouse.move(before.x+24+dx,before.y+20+dy,{steps:6})
 await page.mouse.up()
 const offset=async()=>{
  const box=await frame()
  return box && [Math.round(box.x-before.x),Math.round(box.y-before.y)]
 }
 await expect.poll(offset).toEqual([dx,dy])
 const save=page.getByRole('button',{name:/^保存（(?:Ctrl\+S|⌘S)）$/})
 const moved=await chart.elementHandle()
 await save.click()
 await expect.poll(async()=>(await f.files.openFile(f.alice.token,initial.fileId)).file.revision,{timeout:30000}).not.toBe(initial.revision)
 await expect(save).toBeDisabled()
 assert.ok(await moved.evaluate(node=>node.isConnected))
 await page.reload()
 await expect(chart).toBeVisible({timeout:30000})
 await expect.poll(offset).toEqual([dx,dy])
 assert.deepEqual(errors,[])
})
