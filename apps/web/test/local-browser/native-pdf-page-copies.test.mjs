import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {Readable} from 'node:stream'
import {fileURLToPath} from 'node:url'
import {PDFDocument,PDFHexString,PDFName} from 'pdf-lib'
import {PNG} from 'pngjs'
import {expect} from '@playwright/test'
import {buildLocalApp} from '../../server/src/app.ts'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import {createGlobalConfigService} from '../../server/src/modules/admin/service.ts'
import {launchTestBrowser,recordVerifiedOfficeEffect} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {stubHomeHero} from '../helpers/home-hero.mjs'
import {password} from '../helpers/identity.mjs'
import {mockProviderNetwork} from '../helpers/provider-network.mjs'

const nativePdfDirectory=process.env.DYOFFICE_TEST_NATIVE_PDF_DIST
const fillKey=PDFName.of('GenOfficeStaticFormFills')
async function addStaticFills(doc,fills){
 const png=new PNG({width:3,height:3});png.data.fill(255)
 const picture=await doc.embedPng(PNG.sync.write(png))
 for(const {pageIndex,rect:[x,y,x2,y2]} of fills)doc.getPage(pageIndex).drawImage(picture,{x,y,width:x2-x,height:y2-y})
 doc.catalog.set(fillKey,PDFHexString.fromText(JSON.stringify(fills)))
}
const staticFills=doc=>JSON.parse(doc.catalog.lookup(fillKey)?.decodeText()??'[]')
test('native PDF saves the print selection as editable pages and saves numbered PDF parts',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 let app
 const server=createServer((req,res)=>app.routing(req,res))
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
 const origin='http://localhost:'+server.address().port,f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'zh',autoSave:false,showAssistant:false})
 const doc=await PDFDocument.create(),first=doc.addPage([300,400]),second=doc.addPage([400,300]),form=doc.getForm()
 first.drawText('Portrait section excluded',{x:30,y:330,size:12})
 second.drawText('Searchable landscape section',{x:30,y:270,size:12})
 const shared=form.createTextField('customer'),excluded=form.createTextField('firstPageOnly')
 for(const page of [first,second])shared.addToPage(page,{x:30,y:230,width:160,height:22})
 shared.setText('Ada Lovelace')
 excluded.addToPage(first,{x:30,y:190,width:160,height:22});excluded.setText('Original only')
 const delivery=form.createRadioGroup('delivery')
 delivery.addOptionToPage('Pickup',first,{x:30,y:140,width:20,height:20})
 delivery.addOptionToPage('Courier',second,{x:30,y:140,width:20,height:20})
 delivery.select('Pickup')
 const entry={id:'second-text',kind:'text',pageIndex:1,rect:[45,75,145,99],text:'Second page entry',fontSize:14,color:'#111111',align:'left'}
 await addStaticFills(doc,[{...entry,id:'first-text',pageIndex:0,text:'Omitted page entry'},entry])
 const original=Buffer.from(await doc.save()),{file}=await importFile(f,f.alice.token,original,'fillable.pdf')
 const workspace=createWorkspaceService(f.transactions)
 const sourceFolder=await workspace.createFolder(f.alice.token,{name:'PDF originals',parentId:null})
 const extractFolder=await workspace.createFolder(f.alice.token,{name:'Extracted pages',parentId:null})
 await workspace.moveFile(f.alice.token,file.fileId,{folderId:sourceFolder.id})
 app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,nativePdfDirectory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),
 })
 f.cleanup.unshift(()=>app.close())
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 await stubHomeHero(page)
 const csrf=await(await page.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await page.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=id=>page.frameLocator(`iframe[data-document-id="${id}"]`)
 const source=frame(file.fileId)
 await expect(source.locator('html')).toHaveAttribute('data-document-loading','ready')
 await source.getByRole('button',{name:'页面',exact:true}).click()
 const extractButton=source.getByRole('button',{name:'抽取本页',exact:true})
 const range=source.getByPlaceholder(/页码或范围/)
 const extract=async()=>{
  await extractButton.click()
  await range.fill('２');await range.press('Enter')
 }
 const singleDestination=source.getByRole('dialog',{name:'保存副本到工作区'})
 await extract()
 await expect(singleDestination.getByRole('textbox',{name:'文件名'})).toHaveValue('fillable-p2.pdf',{timeout:5000})
 await expect(singleDestination.getByRole('combobox',{name:'保存位置'})).toHaveValue(sourceFolder.id)
 await singleDestination.getByRole('button',{name:'取消',exact:true}).click()
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 await source.locator('.pdf-page').first().click()
 await page.keyboard.press('ControlOrMeta+p')
 const print=source.getByRole('dialog',{name:'打印',exact:true})
 await print.getByRole('radio',{name:'自定义范围',exact:true}).check()
 const printRange=print.getByPlaceholder('如:1,3,5-8')
 await printRange.fill('1')
 await print.getByRole('combobox',{name:'打印',exact:true}).selectOption('even')
 const saveSelection=print.getByRole('button',{name:'将所选页面另存为 PDF',exact:true})
 await saveSelection.click({timeout:5000})
 await expect(printRange).toHaveClass(/invalid/)
 await printRange.fill('１－２')
 await saveSelection.click()
 await singleDestination.getByRole('textbox',{name:'文件名'}).fill('Customer copy')
 await singleDestination.getByRole('combobox',{name:'保存位置'}).selectOption(extractFolder.id)
 const prepared=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${file.fileId}/pdf/extract-pages/uploads`)
 await singleDestination.getByRole('button',{name:'保存副本',exact:true}).click()
 const response=await prepared
 assert.ok(response.ok(),await response.text())
 assert.deepEqual(response.request().postDataJSON().pages,[2])
 const {fileId:copyId}=await response.json()
 await expect(page).toHaveURL(origin+'/#/file/'+copyId)
 assert.ok((await workspace.listFiles(f.alice.token,{folderId:extractFolder.id})).files.some(file=>file.id===copyId&&file.name==='Customer copy.pdf'))
 const copy=frame(copyId)
 await expect(copy.locator('html')).toHaveAttribute('data-document-loading','ready')
 const field=copy.locator('.pdf-form-layer input[title="customer"]')
 const option=copy.locator('.pdf-form-layer input[type="radio"][title="delivery"]')
 await expect(field).toHaveValue('Ada Lovelace')
 await expect(option).toBeVisible()
 await expect(option).not.toBeChecked()
 const head=async id=>(await f.files.openFile(f.alice.token,id)).file.revision
 const copiedRevision=await head(copyId)
 const printedBytes=await f.files.readFile(f.alice.token,copyId,copiedRevision)
 const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
 const task=getDocument({data:Uint8Array.from(printedBytes)})
 try{
  const printed=await task.promise
  assert.equal(printed.numPages,1)
  const selected=await printed.getPage(1)
  assert.deepEqual(selected.view,[0,0,400,300])
  const printedText=(await selected.getTextContent()).items.map(item=>item.str??'').join(' ')
  assert.match(printedText,/Searchable landscape section/)
  assert.doesNotMatch(printedText,/Portrait section excluded/)
 }finally{await task.destroy()}
 await field.fill('Grace Hopper')
 await option.check()
 await copy.getByRole('button',{name:'填写表单',exact:true}).click()
 await copy.locator('.pdf-page[data-page="0"] .pdf-imgedit-hit').click({timeout:10000})
 await copy.locator('.pdf-del-popup').getByRole('button',{name:'编辑文字',exact:true}).click()
 const fillText=copy.getByPlaceholder('输入要放置的文字',{exact:true})
 await expect(fillText).toHaveValue('Second page entry')
 await fillText.fill('Edited in the extracted copy')
 await copy.locator('.pdf-modal').getByRole('button',{name:'确定',exact:true}).click()
 await expect(copy.locator('.dyoffice-pdf-persistence-state')).toHaveAttribute('data-dirty','true')
 const saveResponse=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${copyId}/pdf/apply-ops/uploads`,{timeout:15000})
 await copy.getByRole('button',{name:'保存',exact:true}).click()
 const staged=await saveResponse
 assert.ok(staged.ok(),await staged.text())
 await expect.poll(()=>head(copyId),{timeout:18000}).not.toBe(copiedRevision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,copyId,await head(copyId)))
 assert.equal(saved.getPageCount(),1)
 assert.deepEqual(saved.getForm().getFields().map(value=>value.getName()),['customer','delivery'])
 assert.equal(saved.getForm().getTextField('customer').getText(),'Grace Hopper')
 assert.deepEqual(staticFills(saved),[{...entry,pageIndex:0,text:'Edited in the extracted copy'}])
 const savedDelivery=saved.getForm().getRadioGroup('delivery')
 assert.deepEqual(savedDelivery.getOptions(),['Courier'])
 assert.equal(savedDelivery.getSelected(),'Courier')
 const folder=await workspace.createFolder(f.alice.token,{name:'PDF batches',parentId:null})
 await page.getByRole('tab',{name:'fillable.pdf',exact:true}).click()
 const splitButton=source.getByRole('button',{name:'拆分 PDF',exact:true})
 if(!await splitButton.isVisible())await source.getByRole('button',{name:'页面',exact:true}).click()
 const split=async()=>{
  await splitButton.click()
  await source.getByPlaceholder(/每 N 页拆分/).press('Enter')
 }
 await split()
 const destination=source.getByRole('dialog',{name:'保存拆分后的 PDF'})
 await destination.getByRole('button',{name:'取消',exact:true}).click()
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,2)
 await split()
 await destination.getByRole('textbox',{name:'文件名前缀'}).fill('Packet')
 await destination.getByRole('combobox',{name:'保存位置'}).selectOption(folder.id)
 let finishes=0
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  if(++finishes!==2)return route.continue()
  const response=await route.fetch()
  assert.equal(response.status(),200)
  await route.abort()
 })
 await destination.getByRole('button',{name:'保存拆分文件',exact:true}).click()
 const confirm=source.getByRole('button',{name:'确认副本保存结果'})
 await expect(confirm).toBeVisible({timeout:20000})
 await expect(page.getByRole('tab',{name:'fillable.pdf',exact:true})).toHaveAttribute('aria-selected','true')
 await expect(page.getByRole('tab',{name:/^Packet-[12]\.pdf$/})).toHaveCount(0)
 await confirm.click()
 await expect(page.getByRole('tab',{name:'首页',exact:true})).toHaveAttribute('aria-selected','true')
 await expect(page.locator('.home')).toContainText('PDF batches')
 const row=name=>page.locator('.recent-row').filter({has:page.getByText(name,{exact:true})})
 await expect(row('Packet-1.pdf').getByRole('checkbox')).toBeChecked()
 await expect(row('Packet-2.pdf')).toBeVisible()
 await expect(page.getByRole('tab',{name:/^Packet-[12]\.pdf$/})).toHaveCount(0)
 assert.equal(finishes,3)
 const parts=(await workspace.listFiles(f.alice.token,{folderId:folder.id})).files
 assert.deepEqual(parts.map(file=>file.name).sort(),['Packet-1.pdf','Packet-2.pdf'])
 assert.equal(await head(file.fileId),file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

const cases=[
 ['extract_pages',{pages:'３，１'},[['source-p1-3.pdf',[400,600]]]],
 ['split_pdf',{pages_per_file:2},[]],
 ['confirm_pdf_copies',{},[['source-1.pdf',[400,500]],['source-2.pdf',[600]]]],
 ['split_pages',{per_page:2},[['source-split.pdf',[200,200,250,250,300,300]]]],
 ['merge_pages',{per_sheet:2},[['source-2in1.pdf',2]]],
 ['extract_pages',{pages:'2'},[]],
 ['split_pdf',{pages_per_file:1},[]],
 ['crop_pages',{pages:'1',left:.1,top:.1,right:.9,bottom:.9},[]],
 ['crop_pages',{pages:'2',left:.1,top:.1,right:.9,bottom:.9},[]],
 ['set_page_size',{width:420,height:595},[]],
 ['insert_blank_page',{after_page:1},[]],
 ['extract_pages',{pages:'2'},[]],
]
async function openAssistantPdf(t,language='zh',configureDocument){
 const origin='http://localhost:4290',f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language,autoSave:false,showAssistant:true})
 const keyring={activeKeyId:'copies',keys:{copies:new Uint8Array(32).fill(37)}}
 const source=await PDFDocument.create()
 for(const width of [400,500,600])source.addPage([width,300]).drawText('Source '+width,{x:30,y:250})
 configureDocument?.(source)
 const original=Buffer.from(await source.save()),{file}=await importFile(f,f.alice.token,original,'source.pdf')
 await createGlobalConfigService({transactions:f.transactions,keyring}).saveGlobalConfig(f.adminSigned.token,0,{upserts:[{id:'fixture',kind:'chat',providerId:'openai',label:'Fixture',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',apiKey:'fixture-key',enabled:true}],defaults:{chat:'fixture'}})
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,rateLimit:{max:5000,windowMs:60000},
  globalConfigKeyring:keyring,providerGateway:{mode:'shared'},codingHarnesses:false,nativePdfDirectory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port:4290,host:'127.0.0.1'})
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1440,height:1000}})
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 await expect(frame.locator('html')).toHaveAttribute('data-document-loading','ready')
 const assistant=frame.locator('.shared-editor-assistant'),rail=frame.locator('.shared-assistant-dock > .ai-rail')
 await expect(assistant.or(rail).filter({visible:true})).toBeVisible()
 if(await rail.isVisible())await rail.click()
 return {f,app,page,frame,assistant,original,file,origin}
}


test('PDF assistant reads and saves every selected form option',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,frame,page,assistant,original}=await openAssistantPdf(t,'en',source=>{
  const regions=source.getForm().createOptionList('Regions')
  regions.addOptions(['North, East','Central','South'])
  regions.enableMultiselect()
  regions.select(['North, East','South'])
  regions.addToPage(source.getPage(0),{x:30,y:80,width:220,height:90})
  regions.acroField.setOptions(regions.getOptions().map(value=>({
   value:PDFHexString.fromText(value),display:PDFHexString.fromText(value+' district'),
  })))
 })
 const calls=[
  ['list_form_fields',{}],
  ['apply_ops',{ops:[{op:'setFormValue',value:{name:'Regions',values:[]}}]}],
  ['list_form_fields',{}],
 ]
 const requests=[]
 await page.route('**/api/v1/ai/turns',route=>{
  const turn=requests.length
  requests.push(route.request().postDataJSON())
  const call=calls[turn]
  if(turn===1){
   const inventory=requests[turn].request.messages.at(-1).results[0].output
   const options=JSON.parse(inventory.match(/ options: (.+) current values: /)[1])
   call[1].ops[0].value.values=['Central district','South district'].map(label=>options.find(option=>option.displayValue===label)?.exportValue)
  }
  const response=call?'event: tool_call\ndata: '+JSON.stringify({id:'call'+turn,name:call[0],input:call[1]})
   :'event: delta\ndata: '+JSON.stringify({text:'Selections checked'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('Select Central district and South district in Regions and verify the selection.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Selections checked',{exact:true})).toBeVisible()
 const lastToolResult=turn=>requests[turn].request.messages.at(-1).results[0]
 assert.match(lastToolResult(1).output,/current values: \["North, East","South"\]/)
 assert.match(lastToolResult(3).output,/current values: \["Central","South"\]/)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.deepEqual(saved.getForm().getOptionList('Regions').getSelected(),['Central','South'])
 assert.deepEqual(Buffer.from(await f.files.readFile(f.alice.token,file.fileId,file.revision)),original)
})

test('PDF assistant lists only surviving widgets in reordered page order',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,original,frame,page,assistant}=await openAssistantPdf(t,'en',source=>{
  const form=source.getForm()
  for(const [index,name] of ['Removed','Second','Third'].entries()){
   form.createTextField(name).addToPage(source.getPage(index),{x:30,y:70,width:200,height:30})
  }
  const group=form.createRadioGroup('Route')
  for(const [index,value] of ['Removed route','Second route','Third route'].entries()){
   group.addOptionToPage(value,source.getPage(index),{x:30,y:130,width:20,height:20})
  }
 })
 const calls=[
  ['apply_ops',{ops:[{op:'deletePage',page:1},{op:'setPageOrder',order:[3,2]}]}],
  ['list_form_fields',{}],
  ['apply_ops',{ops:[{op:'setFormValue',value:{name:'Removed',value:'invisible'}}]}],
 ]
 const results=[]
 await page.route('**/api/v1/ai/turns',route=>{
  const message=route.request().postDataJSON().request.messages.at(-1)
  if(message.role==='tool')results.push(message.results[0])
  const call=calls[results.length]
  const response=call?'event: tool_call\ndata: '+JSON.stringify({id:'layout'+results.length,name:call[0],input:call[1]})
   :'event: delta\ndata: '+JSON.stringify({text:'Layout checked'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('Remove page one, reverse the remaining pages and check their fields.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Layout checked',{exact:true})).toBeVisible()
 assert.ok(!results[0].isError,results[0].output)
 assert.doesNotMatch(results[1].output,/Removed/)
 assert.match(results[1].output,/Third \(text, page 3\)[\s\S]*Second \(text, page 2\)/)
 assert.match(results[1].output,/Route \(radio, page 3\) options\[Third route, Second route\]/)
 assert.equal(results[2].isError,true)
 assert.match(results[2].output,/No field named "Removed"/)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 assert.deepEqual(saved.getPages().map(page=>page.getWidth()),[600,500])
 assert.deepEqual(Buffer.from(await f.files.readFile(f.alice.token,file.fileId,file.revision)),original)
})

test('PDF assistant creates fillable dropdowns and radio groups with explicit defaults',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,frame,page,assistant,original}=await openAssistantPdf(t,'en')
 const radio=(exportValue,x,checked)=>({op:'addFormField',field:{kind:'radio',name:'Delivery',exportValue,checked,page:1,x,y:40,width:20,height:20}})
 const choice=value=>({op:'addFormField',field:{kind:'choice',name:'Region',options:['North','South'],value,required:true,page:2,x:30,y:70,width:180,height:25}})
 const batches=[
  [radio('Pickup',30,false),choice('Unknown')],
  [radio('Pickup',30,false),radio('Courier',80,true),choice('South')],
 ]
 const results=[]
 await page.route('**/api/v1/ai/turns',route=>{
  const message=route.request().postDataJSON().request.messages.at(-1)
  if(message.role==='tool')results.push(message.results[0])
  const ops=batches[results.length]
  const response=ops?'event: tool_call\ndata: '+JSON.stringify({id:'author'+results.length,name:'apply_ops',input:{ops}})
   :'event: delta\ndata: '+JSON.stringify({text:'Fields drafted'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('Create a Delivery radio group defaulting to Courier and a required Region dropdown defaulting to South.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Fields drafted',{exact:true})).toBeVisible()
 assert.equal(results[0].isError,true)
 assert.match(results[0].output,/field.options/)
 assert.ok(!results[1].isError,results[1].output)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const created=await head()
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,created))
 const form=saved.getForm(),delivery=form.getRadioGroup('Delivery'),region=form.getDropdown('Region')
 assert.deepEqual(delivery.getOptions(),['Pickup','Courier'])
 assert.equal(delivery.getSelected(),'Courier')
 assert.deepEqual(region.getOptions(),['North','South'])
 assert.deepEqual(region.getSelected(),['South'])
 assert.equal(region.isRequired(),true)
 await page.reload()
 await expect(frame.locator('html')).toHaveAttribute('data-document-loading','ready')
 const buttons=frame.getByRole('radio',{name:'Delivery',exact:true})
 await expect(buttons.last()).toBeChecked()
 await buttons.first().check()
 const dropdown=frame.getByRole('button',{name:'Region',exact:true})
 await dropdown.click()
 await frame.getByRole('option',{name:'North',exact:true}).click()
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(created)
 const filled=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))).getForm()
 assert.equal(filled.getRadioGroup('Delivery').getSelected(),'Pickup')
 assert.deepEqual(filled.getDropdown('Region').getSelected(),['North'])
 assert.deepEqual(Buffer.from(await f.files.readFile(f.alice.token,file.fileId,file.revision)),original)
})

test('PDF assistant rejects conflicting additions to a saved radio group before saving',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,frame,page,assistant,original}=await openAssistantPdf(t,'en',source=>{
  const group=source.getForm().createRadioGroup('Delivery')
  group.addOptionToPage('Pickup',source.getPage(0),{x:30,y:40,width:20,height:20})
  group.select('Pickup')
  const locked=source.getForm().createRadioGroup('Approved')
  locked.addOptionToPage('Original',source.getPage(0),{x:80,y:40,width:20,height:20})
  locked.select('Original')
  locked.enableReadOnly()
 })
 const add=(exportValue,x,checked=false,name='Delivery')=>({op:'addFormField',field:{kind:'radio',name,exportValue,checked,page:2,x,y:40,width:20,height:20}})
 const batches=[
  [add('Mail',30),add('Pickup',80)],
  [add('Courier',80,true)],
  [add('Courier',120)],
  [add('Mail',30,true)],
  [add('Mail',30),add('Extra',80,true,'Approved')],
  [add('Mail',30)],
 ]
 const results=[]
 await page.route('**/api/v1/ai/turns',route=>{
  const message=route.request().postDataJSON().request.messages.at(-1)
  if(message.role==='tool')results.push(message.results[0])
  const ops=batches[results.length]
  const response=ops?'event: tool_call\ndata: '+JSON.stringify({id:'radio'+results.length,name:'apply_ops',input:{ops}})
   :'event: delta\ndata: '+JSON.stringify({text:'Radio options checked'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('Add Courier and Mail to Delivery, with Courier selected.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Radio options checked',{exact:true})).toBeVisible()
 assert.deepEqual(results.map(r=>!!r.isError),[true,false,true,true,true,false])
 assert.match(results[0].output,/already has option "Pickup"/)
 assert.match(results[2].output,/already has option "Courier"/)
 assert.match(results[3].output,/pending checked default/)
 assert.match(results[4].output,/Approved.*read-only/)
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const saved=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))
 const group=saved.getForm().getRadioGroup('Delivery')
 assert.deepEqual(group.getOptions(),['Pickup','Courier','Mail'])
 assert.equal(group.getSelected(),'Courier')
 const locked=saved.getForm().getRadioGroup('Approved')
 assert.deepEqual(locked.getOptions(),['Original'])
 assert.equal(locked.getSelected(),'Original')
 assert.equal(locked.isReadOnly(),true)
 assert.deepEqual(Buffer.from(await f.files.readFile(f.alice.token,file.fileId,file.revision)),original)
})

test('PDF assistant respects text field length before saving a batch',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,frame,page,assistant,original}=await openAssistantPdf(t,'en',source=>{
  const form=source.getForm(),code=form.createTextField('Code'),note=form.createTextField('Note')
  code.setMaxLength(3)
  code.setText('OLD')
  note.setText('Original')
  code.addToPage(source.getPage(0),{x:40,y:120,width:140,height:25})
  note.addToPage(source.getPage(0),{x:40,y:80,width:140,height:25})
 })
 const control=frame.getByRole('textbox',{name:'Code',exact:true})
 await expect(control).toHaveAttribute('maxlength','3')
 const set=(name,value)=>({op:'setFormValue',value:{name,value}})
 const calls=[
  ['list_form_fields',{}],
  ['apply_ops',{ops:[set('Note','Partial'),set('Code','AB😀')]}],
  ['apply_ops',{ops:[set('Code','新12')]}],
 ]
 const results=[]
 await page.route('**/api/v1/ai/turns',route=>{
  const message=route.request().postDataJSON().request.messages.at(-1)
  if(message.role==='tool')results.push(message.results[0])
  const call=calls[results.length]
  const response=call?'event: tool_call\ndata: '+JSON.stringify({id:'limit'+results.length,name:call[0],input:call[1]})
   :'event: delta\ndata: '+JSON.stringify({text:'Code checked'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('Check the length limit and fill the Code field.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Code checked',{exact:true})).toBeVisible()
 assert.match(results[0].output,/Code .*maxLength: 3/)
 assert.equal(results[1].isError,true)
 assert.match(results[1].output,/supplied value has 4/)
 assert.ok(!results[2].isError,results[2].output)
 await expect(control).toHaveValue('新12')
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const assistantRevision=await head()
 const form=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,assistantRevision))).getForm()
 assert.equal(form.getTextField('Code').getMaxLength(),3)
 assert.equal(form.getTextField('Code').getText(),'新12')
 assert.equal(form.getTextField('Note').getText(),'Original')
 await control.fill('')
 await control.pressSequentially('ABCD')
 await expect(control).toHaveValue('ABC')
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(assistantRevision)
 const manual=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))).getForm()
 assert.equal(manual.getTextField('Code').getText(),'ABC')
 assert.deepEqual(Buffer.from(await f.files.readFile(f.alice.token,file.fileId,file.revision)),original)
})

test('PDF assistant masks stored and pending password field values in its inventory',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {file,f,frame,page,assistant}=await openAssistantPdf(t,'en',source=>{
  const form=source.getForm()
  for(const [i,name] of ['Stored','Edited','Public'].entries()){
   const field=form.createTextField(name)
   if(name!=='Public'){field.enablePassword();field.enableRequired()}
   field.setText(['stored-fixture-value','prior-fixture-value','Visible note'][i])
   field.addToPage(source.getPage(0),{x:40,y:160-i*40,width:180,height:25})
  }
 })
 const input=frame.locator('input[title="Edited"]')
 await expect(input).toHaveAttribute('type','password')
 await input.fill('draft-fixture-value')
 const requests=[]
 await page.route('**/api/v1/ai/turns',route=>{
  requests.push(route.request().postDataJSON())
  const response=requests.length===1?'event: tool_call\ndata: '+JSON.stringify({id:'inventory',name:'list_form_fields',input:{}})
   :'event: delta\ndata: '+JSON.stringify({text:'Inventory checked'})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 await assistant.getByRole('textbox',{name:'Message'}).fill('List the form fields.')
 await assistant.getByRole('button',{name:'Send',exact:true}).click()
 await expect(assistant.getByText('Inventory checked',{exact:true})).toBeVisible()
 const inventory=requests[1].request.messages.at(-1).results[0].output
 for(const name of ['Stored','Edited'])assert.ok(inventory.includes('[required] '+name+' (password, page 1) current value: (hidden)'))
 assert.match(inventory,/Public .*current value: Visible note/)
 assert.doesNotMatch(JSON.stringify(requests),/(stored|prior|draft)-fixture-value/)
 await expect(input).toHaveValue('draft-fixture-value')
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const saved=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))).getForm()
 assert.ok(saved.getTextField('Edited').isPassword())
 assert.equal(saved.getTextField('Edited').getText(),'draft-fixture-value')
 assert.equal(saved.getTextField('Stored').getText(),'stored-fixture-value')
})

test('PDF finish filling checks visible required choice fields and focuses the first missing control',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {frame,file,f,page,assistant}=await openAssistantPdf(t,'en',source=>{
  const form=source.getForm(),page=source.getPage(0)
  const radio=form.createRadioGroup('Route')
  radio.addOptionToPage('Mail',page,{x:40,y:160,width:20,height:20})
  radio.enableRequired()
  radio.clear()
  const regions=form.createOptionList('Regions')
  regions.addOptions(['East','West'])
  regions.enableMultiselect()
  regions.enableRequired()
  regions.select(['East','West'])
  regions.addToPage(page,{x:40,y:75,width:130,height:60})
  const desk=form.createDropdown('Desk')
  desk.addOptions(['Office'])
  desk.enableEditing()
  desk.enableRequired()
  desk.addToPage(page,{x:40,y:30,width:130,height:25})
 })
 const inventories=[]
 let turn=0
 await page.route('**/api/v1/ai/turns',route=>{
  const message=route.request().postDataJSON().request.messages.at(-1)
  if(message.role==='tool')inventories.push(message.results[0].output)
  const response=turn++%2===0?'event: tool_call\ndata: '+JSON.stringify({id:'fields'+turn,name:'list_form_fields',input:{}})
   :'event: delta\ndata: '+JSON.stringify({text:'Checked fields '+inventories.length})
  return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
 })
 const checkInventory=async state=>{
  const next=inventories.length+1
  await assistant.getByRole('textbox',{name:'Message'}).fill('Check which fields are required.')
  await assistant.getByRole('button',{name:'Send',exact:true}).click()
  await expect(assistant.getByText('Checked fields '+next,{exact:true})).toBeVisible()
  for(const name of ['Route','Regions','Desk'])assert.ok(inventories.at(-1).includes('[required, '+state+'] '+name))
 }
 await frame.getByRole('button',{name:'Fill Form',exact:true}).click()
 const radio=frame.getByRole('radio',{name:'Route'}),list=frame.getByRole('listbox',{name:'Regions'}),desk=frame.getByRole('combobox',{name:'Desk'})
 const finish=frame.getByRole('button',{name:'Finish filling'})
 await list.selectOption([])
 await finish.click()
 await expect(frame.getByText('3 required fields are still empty',{exact:true})).toBeVisible()
 await expect(radio).toBeFocused()
 for(const control of [radio,list,desk])await expect(control).toHaveAttribute('aria-invalid','true')
 await checkInventory('missing')
 await radio.check()
 await list.selectOption(['West'])
 await finish.click()
 await expect(desk).toBeFocused()
 await desk.fill('Field office')
 for(const control of [radio,list,desk])await expect(control).toHaveAttribute('aria-invalid','false')
 await finish.click()
 await expect(frame.getByText('Form completion check passed',{exact:true})).toBeVisible()
 await checkInventory('filled')
 const head=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 assert.equal(await head(),file.revision)
 await frame.getByRole('button',{name:'Save',exact:true}).click()
 await expect.poll(head,{timeout:15000}).not.toBe(file.revision)
 const saved=(await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,await head()))).getForm()
 assert.equal(saved.getRadioGroup('Route').getSelected(),'Mail')
 assert.deepEqual(saved.getOptionList('Regions').getSelected(),['West'])
 assert.deepEqual(saved.getDropdown('Desk').getSelected(),['Field office'])
})

test('PDF assistant keeps an unsent draft awake when collapsed',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {frame,assistant,page}=await openAssistantPdf(t,'en')
 const canSleep=()=>frame.locator('html').evaluate(()=>window.dyofficeEditorCanSleep?.()??true)
 const message=assistant.getByRole('textbox',{name:'Message',exact:true})
 await message.fill('Compare these two pages')
 await assistant.getByRole('button',{name:'Collapse AI assistant'}).click()
 await page.getByRole('tab',{name:'首页',exact:true}).click()
 assert.equal(await canSleep(),false)
 await page.getByRole('tab',{name:'source.pdf',exact:true}).click()
 await frame.getByRole('button',{name:'Expand AI assistant'}).click()
 await expect(message).toHaveValue('Compare these two pages')
 await message.fill('')
 await expect.poll(canSleep).toBe(true)
})

test('English PDF assistant confirms the crop bounds and paper preset before saving',{skip:!nativePdfDirectory,timeout:90000},async t=>{
 const {f,file,page,assistant}=await openAssistantPdf(t,'en')
 const operations=[
  ['crop_pages',{pages:'2',left:.29,top:.1,right:.9,bottom:.875}],
  ['set_page_size',{preset:'A5'}],
 ]
 for(const [name,input] of operations){
  let turn=0
  await page.route('**/api/v1/ai/turns',route=>{
   const response=turn++===0
    ?'event: tool_call\ndata: '+JSON.stringify({id:name,name,input})
    :'event: delta\ndata: '+JSON.stringify({text:'Finished '+name})
   return route.fulfill({contentType:'text/event-stream',body:response+'\n\nevent: done\ndata: {}\n\n'})
  })
  const prompt=page.waitForEvent('dialog',{timeout:15000}).then(async dialog=>{
   const message=dialog.message()
   if(name==='crop_pages')await dialog.dismiss()
   else await dialog.accept()
   return message
  })
  await assistant.getByRole('textbox',{name:'Message'}).fill(name)
  await assistant.getByRole('button',{name:'Send',exact:true}).click()
  const message=await prompt
  await expect(assistant.getByText('Finished '+name,{exact:true})).toBeVisible()
  const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
  if(name==='crop_pages'){
   assert.match(message,/page 2.*left 29%, top 10%, right 90%, bottom 87.5%/i)
   assert.match(message,/hidden content/i)
   assert.equal(saved.revision,file.revision)
  }else{
   assert.match(message,/all pages.*A5.*420 × 595 pt.*save a new revision/i)
   assert.notEqual(saved.revision,file.revision)
   const pdf=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,saved.revision))
   assert.deepEqual(pdf.getPages().map(item=>item.getSize()),Array(3).fill({width:420,height:595}))
  }
  await page.unroute('**/api/v1/ai/turns')
 }
})

test('native PDF assistant and ribbon save separate page copies',{skip:!nativePdfDirectory,timeout:150000},async t=>{
 const {f,app,page,frame,assistant,original,file,origin}=await openAssistantPdf(t)
 let confirmationCount=0
 const splitFolder=await createWorkspaceService(f.transactions).createFolder(f.alice.token,{name:'Assistant parts',parentId:null})
 const copyPrompts=[]
 const copyStages=[]
 page.on('request',req=>{if(/\/pdf\/(?:extract-pages|split|page-layout)\/uploads$/.test(req.url()))copyStages.push(req.url())})
 page.on('dialog',async dialog=>{
  if(dialog.type()!=='confirm'){await dialog.dismiss();return}
  if(dialog.message().includes('工作区')){
   copyPrompts.push(dialog.message())
   if(dialog.message().includes('提取第 2 页'))await dialog.dismiss()
   else await dialog.accept()
   return
  }
  confirmationCount++
  if(confirmationCount===1)await dialog.dismiss()
  else await dialog.accept()
 })
 let turn=0
 let dropped=false
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  if(turn!==3||dropped){await route.continue();return}
  try{
   const request=route.request()
   const response=await app.inject({method:'POST',url:new URL(request.url()).pathname,headers:await request.allHeaders()})
   dropped=response.statusCode===200
   if(!dropped)t.diagnostic('finish response: '+response.statusCode)
  }finally{await route.abort('failed')}
 })
 const network=mockProviderNetwork(t,()=>{
  const index=Math.floor(turn/2),[name,input]=cases[index],isTool=turn++%2===0
  const delta=isTool?{tool_calls:[{index:0,id:'call-'+turn,type:'function',function:{name,arguments:JSON.stringify(input)}}]}:{content:'Finished case '+index}
  return Readable.from([Buffer.from('data: '+JSON.stringify({choices:[{delta,finish_reason:isTool?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n')])
 })
 for(const [index,[name,,outputs]] of cases.entries()){
  const stagesBefore=copyStages.length
  const request=page.waitForRequest(req=>req.method()==='POST'&&new URL(req.url()).pathname==='/api/v1/ai/turns')
  await assistant.getByRole('textbox',{name:'消息'}).fill(name+' '+index)
  await assistant.getByRole('button',{name:'发送',exact:true}).click()
  const {tools,system}=(await request).postDataJSON().request
  assert.ok(tools.some(tool=>tool.name===name),`Missing native PDF tool ${name}`)
  if(index===0){
   assert.match(system,/Ordinary edits create unsaved drafts/)
   assert.match(system,/crop_pages, set_page_size, replace_pages.*user confirmation.*new revision/)
   assert.match(system,/extract_pages, split_pdf, split_pages, merge_pages.*separate saved PDF/)
  }
  if(name==='split_pdf'){
   const picker=frame.getByRole('dialog',{name:'保存拆分后的 PDF'})
   if(index===1){
    await picker.getByRole('combobox',{name:'保存位置'}).selectOption(splitFolder.id)
    await picker.getByRole('button',{name:'保存拆分文件',exact:true}).click()
   }else await picker.getByRole('button',{name:'取消',exact:true}).click()
  }
  await expect(assistant.getByText('Finished case '+index,{exact:true})).toBeAttached({timeout:20000})
  const reply=JSON.parse(network.wire.toString()).messages.filter(message=>message.role==='tool').at(-1)
  if(name==='split_pdf'){
   if(index!==1){
    assert.match(reply.content,/user canceled/i)
    assert.equal(copyStages.length,stagesBefore)
    continue
   }
   assert.equal(dropped,true)
   assert.match(reply.content,/batch incomplete.*confirm_pdf_copies/)
   await expect(page).toHaveURL(origin+'/#/file/'+file.fileId)
   continue
  }
  if(name==='insert_blank_page'){
   assert.match(reply.content,/blank page/i)
   continue
  }
  if(name==='crop_pages'||name==='set_page_size'){
   if(name==='crop_pages'&&confirmationCount===1){
    assert.match(reply.content,/user canceled/)
    assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
    continue
   }
   assert.match(reply.content,/saved a new revision/i)
   const {file:saved}=await f.files.openFile(f.alice.token,file.fileId)
   assert.notEqual(saved.revision,file.revision)
   const pdf=await PDFDocument.load(await f.files.readFile(f.alice.token,file.fileId,saved.revision))
   if(name==='crop_pages'){
    assert.equal(pdf.getPage(0).getCropBox().width,400)
    assert.equal(pdf.getPage(1).getCropBox().width,400)
    assert.equal(pdf.getPage(1).getCropBox().height,240)
    assert.equal(pdf.getPage(1).getWidth(),500)
   }else assert.deepEqual(pdf.getPages().map(item=>item.getSize()),Array(3).fill({width:420,height:595}))
   continue
  }
  if(!outputs.length){
   if(name==='extract_pages'&&index!==cases.length-1){
    assert.match(reply.content,/user canceled/i)
    assert.equal(copyStages.length,stagesBefore)
    assert.equal((await f.files.listFiles(f.alice.token)).files.length,6)
   }else assert.match(reply.content,/Save or discard PDF changes/)
   continue
  }
  const entries=(await f.files.listFiles(f.alice.token)).files
  let last
  for(const [output,geometry] of outputs){
   const entry=entries.find(item=>item.name===output)
   assert.ok(entry,reply?.content)
   last=entry.id
   const {file:saved}=await f.files.openFile(f.alice.token,entry.id)
   assert.ok(reply.content.includes(saved.fileId)&&reply.content.includes(saved.revision),reply.content)
   const bytes=await f.files.readFile(f.alice.token,entry.id,saved.revision)
   const pdf=await PDFDocument.load(bytes)
   assert.deepEqual(Array.isArray(geometry)?pdf.getPages().map(item=>item.getWidth()):pdf.getPageCount(),geometry)
   if(name==='merge_pages'){
    const text=execFileSync('pdftotext',['-','-'],{input:bytes,encoding:'utf8'})
    assert.deepEqual(text.match(/Source \d+/g),['Source 400','Source 500','Source 600'])
   }
  }
  if(name==='confirm_pdf_copies'){
   await expect(page.getByRole('tab',{name:'首页',exact:true})).toHaveAttribute('aria-selected','true')
   await expect(page.locator('.home')).toContainText('Assistant parts')
   await expect(page.getByRole('tab',{name:/^source-[12]\.pdf$/})).toHaveCount(0)
   const parts=(await createWorkspaceService(f.transactions).listFiles(f.alice.token,{folderId:splitFolder.id})).files
   assert.deepEqual(parts.map(part=>part.name).sort(),['source-1.pdf','source-2.pdf'])
   await page.getByRole('tab',{name:'source.pdf',exact:true}).click()
   continue
  }
  await expect(page).toHaveURL(origin+'/#/file/'+last)
  await expect(page.frameLocator(`iframe[data-document-id="${last}"]`).locator('html')).toHaveAttribute('data-document-loading','ready')
  await page.getByText('source.pdf',{exact:true}).first().click()
 }
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,6)
 assert.equal(confirmationCount,3)
 assert.equal(copyPrompts.length,6)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 for(const effect of ['extract_pages','confirm_pdf_copies','split_pages','merge_pages','crop_pages','set_page_size']){
  recordVerifiedOfficeEffect('pdf',effect)
 }
 await frame.getByRole('button',{name:/^撤销/}).click()
 await frame.getByRole('button',{name:'页面',exact:true}).click()
 await frame.getByRole('button',{name:'抽取本页',exact:true}).click()
 await frame.getByPlaceholder(/页码或范围/).fill('2')
 let ribbonFile
 await page.route(/\/api\/v1\/uploads\/[^/]+\/finish(?:\?.*)?$/,async route=>{
  try{
   const request=route.request()
   const response=await app.inject({method:'POST',url:request.url(),headers:await request.allHeaders()})
   assert.equal(response.statusCode,200)
   ribbonFile=response.json().file
  }finally{await route.abort('failed')}
 },{times:1})
 await frame.getByPlaceholder(/页码或范围/).press('Enter')
 const destination=frame.getByRole('dialog',{name:'保存副本到工作区'})
 await destination.getByRole('textbox',{name:'文件名'}).fill('source-p1-3.pdf')
 await destination.getByRole('button',{name:'保存副本',exact:true}).click()
 const confirm=frame.getByRole('button',{name:'确认副本保存结果'})
 await expect(confirm).toBeVisible({timeout:20000})
 assert.ok(ribbonFile)
 const last=ribbonFile.fileId
 await confirm.click()
 await expect(page).toHaveURL(origin+'/#/file/'+last)
 await expect(page.frameLocator(`iframe[data-document-id="${last}"]`).locator('html')).toHaveAttribute('data-document-loading','ready')
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,7)
 const entries=(await f.files.listFiles(f.alice.token)).files
 assert.equal(entries.find(entry=>entry.id===last).name,'source-p1-3-2.pdf')
 const earlier=entries.find(entry=>entry.name==='source-p1-3.pdf')
 assert.notEqual(earlier.id,last)
 const earlierFile=(await f.files.openFile(f.alice.token,earlier.id)).file
 assert.equal((await PDFDocument.load(await f.files.readFile(f.alice.token,earlier.id,earlierFile.revision))).getPageCount(),2)
 assert.notEqual(last,file.fileId)
 const {file:actual}=await f.files.openFile(f.alice.token,last)
 assert.equal((await PDFDocument.load(await f.files.readFile(f.alice.token,last,actual.revision))).getPageCount(),1)

 const workspace=createWorkspaceService(f.transactions)
 const layoutFolder=await workspace.createFolder(f.alice.token,{name:'Printed layouts',parentId:null})
 const occupied=(await importFile(f,f.alice.token,original,'拼版.PDF')).file
 await workspace.moveFile(f.alice.token,occupied.fileId,{folderId:layoutFolder.id})
 const casesFromRibbon=[
  ['拆分 PDF',[1,2],async modal=>{
   await modal.getByPlaceholder(/每 N 页/).fill('2')
   await modal.getByPlaceholder(/每 N 页/).press('Enter')
   await frame.getByRole('dialog',{name:'保存拆分后的 PDF'}).getByRole('button',{name:'保存拆分文件',exact:true}).click()
  }],
  ['拆分页面',[6],modal=>modal.getByRole('button',{name:'1 分 2',exact:true}).click()],
  ['合并页面',[1],async modal=>{
   await modal.getByLabel('每张合并页数').fill('3')
   await modal.getByLabel('显示分隔线').check()
   await modal.getByLabel('每张合并页数').press('Enter')
  }],
 ]
 const sourceRevision=(await f.files.openFile(f.alice.token,file.fileId)).file.revision
 const sourceBytes=await f.files.readFile(f.alice.token,file.fileId,sourceRevision)
 const layoutResponses=[]
 page.on('response',response=>{
  if(/\/(lease|page-layout\/uploads)$/.test(response.url()))layoutResponses.push(response)
 })
 for(const [label,expected,submit] of casesFromRibbon){
  await page.getByRole('tab',{name:'source.pdf',exact:true}).click()
  await expect.poll(()=>frame.locator('html').evaluate(()=>window.dyofficeEditorCanClose())).toBe(true)
  const previous=new Set((await f.files.listFiles(f.alice.token)).files.map(item=>item.id))
  await frame.getByRole('button',{name:label,exact:true}).click()
  await submit(frame.locator('.pdf-modal'))
  if(label!=='拆分 PDF'){
   const destination=frame.getByRole('dialog',{name:'保存副本到工作区'})
   const expectedName=label==='拆分页面'?'source-split.pdf':'source-3in1.pdf'
   await expect(destination.getByRole('textbox',{name:'文件名'})).toHaveValue(expectedName)
   await destination.getByRole('textbox',{name:'文件名'}).fill(label==='合并页面'?'拼版.pdf':label+'.pdf')
   await destination.getByRole('combobox',{name:'保存位置'}).selectOption(layoutFolder.id)
   await destination.getByRole('button',{name:'保存副本',exact:true}).click()
  }
  const added=async()=>(await f.files.listFiles(f.alice.token)).files.filter(item=>!previous.has(item.id))
  try{
   await expect.poll(async()=>(await added()).length,{timeout:15000,message:label}).toBe(expected.length)
  }catch(error){
   for(const response of layoutResponses)t.diagnostic(`${response.request().method()} ${new URL(response.url()).pathname} ${response.status()} ${response.ok()?'':await response.text()}`)
   t.diagnostic(await frame.locator('.dyoffice-pdf-persistence-state').getAttribute('title')??'No persistence error')
   throw error
  }
  const newFiles=await added()
  if(label!=='拆分 PDF')assert.ok((await workspace.listFiles(f.alice.token,{folderId:layoutFolder.id})).files.some(file=>file.id===newFiles[0].id&&file.name===(label==='合并页面'?'拼版-2.pdf':label+'.pdf')))
  const pageCounts=[]
  for(const item of newFiles){
   const {file:saved}=await f.files.openFile(f.alice.token,item.id)
   const output=await PDFDocument.load(await f.files.readFile(f.alice.token,item.id,saved.revision))
   pageCounts.push(output.getPageCount())
   const outputFrame=page.locator(`iframe[data-document-id="${item.id}"]`)
   if(label==='拆分 PDF')await expect(outputFrame).toHaveCount(0)
   else await expect(outputFrame).toBeAttached()
  }
  if(label==='拆分 PDF')await expect(page.getByRole('tab',{name:'首页',exact:true})).toHaveAttribute('aria-selected','true')
  assert.deepEqual(pageCounts.sort((a,b)=>a-b),expected,label)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,sourceRevision)
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,occupied.fileId,occupied.revision),original)
 assert.equal((await f.files.openFile(f.alice.token,occupied.fileId)).file.revision,occupied.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,sourceRevision),sourceBytes)
 await page.getByRole('tab',{name:'source.pdf',exact:true}).click()
 const targetFrame=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 const imported=await PDFDocument.create()
 imported.addPage([700,300]).drawText('Imported marker',{x:25,y:260})
 const importedBytes=Buffer.from(await imported.save())
 const chooser=page.waitForEvent('filechooser')
 await targetFrame.getByRole('button',{name:'导入页面',exact:true}).click()
 await targetFrame.getByLabel('选择来源 PDF', {exact:true}).click()
 const fileChooser=await chooser
 await fileChooser.setFiles({name:'import.pdf',mimeType:'application/pdf',buffer:importedBytes})
 const route='/api/v1/files/'+file.fileId
 const saved=page.waitForResponse(response=>{
  if(response.request().method()!=='POST')return false
  const path=new URL(response.url()).pathname
  return path===route+'/commits'||path===route+'/pdf/insert-pages/uploads'&&!response.ok()
 },{timeout:25000})
 await targetFrame.getByRole('button',{name:'确认导入并保存'}).click()
 const saveResponse=await saved
 assert.ok(saveResponse.ok(),await saveResponse.text())
 const {revision}=await saveResponse.json()
 const {file:inserted}=await f.files.openFile(f.alice.token,file.fileId)
 assert.equal(inserted.revision,revision)
 assert.notEqual(inserted.revision,sourceRevision)
 const insertedBytes=await f.files.readFile(f.alice.token,file.fileId,inserted.revision)
 const insertedDoc=await PDFDocument.load(insertedBytes)
 assert.equal(insertedDoc.getPageCount(),4)
 const insertedText=await (await import('../../../pdf/src/main/text-edit.ts')).readPdfLeafObjects(insertedBytes)
 assert.ok(insertedText.some(item=>item.type===1&&item.text.includes('Imported marker')))
 const pageTexts=execFileSync('pdftotext',['-','-'],{input:insertedBytes,encoding:'utf8'}).split('\f').map(text=>text.trim())
 assert.equal(pageTexts.filter(text=>text.includes('Imported marker')).length,1)
 assert.equal(pageTexts.filter(text=>text.includes('Source 400')).length,1)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,sourceRevision),sourceBytes)
})

test('native PDF assistant replaces only the confirmed page and splits the saved result',{skip:!nativePdfDirectory,timeout:120000},async t=>{
 const port=4290,origin='http://localhost:'+port,f=await fileFixture(t,{origin,buildApp:false})
 const keyring={activeKeyId:'replace',keys:{replace:new Uint8Array(32).fill(37)}}
 await createGlobalConfigService({transactions:f.transactions,keyring}).saveGlobalConfig(f.adminSigned.token,0,{
  upserts:[{id:'fixture',kind:'chat',providerId:'openai',label:'Fixture',model:'synthetic',baseUrl:'https://provider.example/v1/chat/completions',apiKey:'fixture-key',enabled:true}],
  defaults:{chat:'fixture'},
 })
 const originalDoc=await PDFDocument.create()
 for(const width of [400,500,600])originalDoc.addPage([width,300]).drawText('Source '+width,{x:30,y:250})
 const retained={id:'fixture-static-text',kind:'text',pageIndex:2,rect:[50,70,140,97],text:'Retained entry'}
 await addStaticFills(originalDoc,[{...retained,id:'old-static-text',pageIndex:1,text:'Old entry'},retained])
 const original=Buffer.from(await originalDoc.save()),{file}=await importFile(f,f.alice.token,original,'replace-source.pdf')
 const app=await buildLocalApp({
  db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,
  globalConfigKeyring:keyring,providerGateway:{mode:'shared'},codingHarnesses:false,nativePdfDirectory,
  localShellDirectory:process.env.DYOFFICE_TEST_LOCAL_SHELL_DIRECTORY??fileURLToPath(new URL('../../dist-local-shell',import.meta.url)),
 })
 f.cleanup.unshift(()=>app.close())
 await app.listen({port,host:'127.0.0.1'})
 const network=mockProviderNetwork(t,()=>{
  const {messages}=JSON.parse(network.wire.toString()),last=messages.at(-1)
  const content=messages.findLast(message=>message.role==='user')?.content
  const prompt=typeof content==='string'?content:content?.map(part=>part.text??'').join(' ')
  const split=prompt?.includes('每两页另存为副本')
  const action=split?{name:'split_pdf',arguments:'{"pages_per_file":2}'}:{name:'replace_pages',arguments:'{"pages":"2"}'}
  const result=last.role==='tool'?JSON.parse(last.content):undefined
  if(result){
   assert.ok(!result.isError,result.output)
   assert.match(result.output,split?/Saved 2 PDF file/:/Replaced the selected pages and saved a new revision/)
  }
  const delta=result?{content:split?'已保存两个副本':'已保存替换页'}:{tool_calls:[{index:0,id:action.name,type:'function',function:action}]}
  return Readable.from([Buffer.from('data: '+JSON.stringify({choices:[{delta,finish_reason:result?'stop':'tool_calls'}]})+'\n\ndata: [DONE]\n\n')])
 })
 const browser=await launchTestBrowser();f.cleanup.unshift(()=>browser.close())
 const page=await browser.newPage()
 await stubHomeHero(page)
 await page.goto(origin)
 await page.getByLabel('用户名',{exact:true}).fill('alice')
 await page.getByLabel('密码',{exact:true}).fill(password)
 await page.getByRole('button',{name:'登录',exact:true}).click()
 await expect(page.locator('.home')).toBeVisible()
 await page.goto(origin+'/#/file/'+file.fileId)
 const frame=page.frameLocator(`iframe[data-document-id="${file.fileId}"]`)
 const assistant=frame.locator('.shared-editor-assistant')
 async function send(prompt){
  await expect(frame.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  await expect(frame.locator('.dyoffice-pdf-persistence-state')).toHaveText('已保存')
  const composer=assistant.getByRole('textbox',{name:'消息'})
  if(!await composer.isVisible())await frame.getByRole('button',{name:'AI 助手',exact:true}).click()
  await composer.fill(prompt)
  await assistant.getByRole('button',{name:'发送',exact:true}).click()
 }
 await send('替换第二页')
 const dialog=frame.getByRole('dialog',{name:'替换第 2 页',exact:true})
 await expect(dialog).toBeVisible({timeout:20000})
 const confirm=dialog.getByRole('button',{name:'确认替换并保存'})
 await expect(confirm).toBeDisabled()
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 const replacement=await PDFDocument.create()
 replacement.addPage([710,300]).drawText('Replacement marker',{x:25,y:260})
 await addStaticFills(replacement,[{...retained,pageIndex:0,text:'New entry'}])
 const replacementBytes=Buffer.from(await replacement.save())
 const {file:workspaceReplacement}=await importFile(f,f.alice.token,replacementBytes,'replacement.pdf')
 await dialog.getByRole('button',{name:'从工作区选择…',exact:true}).click()
 const picker=frame.getByRole('dialog',{name:'选择来源 PDF',exact:true})
 await picker.getByRole('listbox',{name:'工作区文件',exact:true}).selectOption(workspaceReplacement.fileId)
 const [readSource]=await Promise.all([
  page.waitForResponse(response=>new URL(response.url()).pathname===`/api/v1/files/${workspaceReplacement.fileId}/content`),
  picker.getByRole('button',{name:'使用所选文件',exact:true}).click(),
 ])
 assert.ok(readSource.ok())
 assert.equal(new URL(readSource.url()).searchParams.get('revision'),workspaceReplacement.revision)
 await expect(confirm).toBeEnabled()
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
 const stage=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/v1/files/'+file.fileId+'/pdf/replace-pages/uploads')
 await confirm.click()
 const staged=await stage
 assert.ok(staged.ok(),await staged.text())
 await expect(assistant.getByText('已保存替换页',{exact:true})).toBeAttached({timeout:30000})
 const {file:replaced}=await f.files.openFile(f.alice.token,file.fileId)
 assert.notEqual(replaced.revision,file.revision)
 const bytes=await f.files.readFile(f.alice.token,file.fileId,replaced.revision)
 const replacedDoc=await PDFDocument.load(bytes)
 assert.deepEqual(replacedDoc.getPages().map(value=>value.getWidth()),[400,710,600])
 const [oldFill,newFill]=staticFills(replacedDoc)
 assert.deepEqual(oldFill,retained)
 assert.notEqual(newFill.id,retained.id)
 assert.deepEqual(newFill,{...retained,id:newFill.id,pageIndex:1,text:'New entry'})
 const texts=execFileSync('pdftotext',['-','-'],{input:bytes,encoding:'utf8'}).split('\f').map(text=>text.trim()).filter(Boolean)
 assert.deepEqual(texts,['Source 400','Replacement marker','Source 600'])
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
 await page.reload({waitUntil:'commit'})
 page.once('dialog',dialog=>dialog.accept())
 await send('每两页另存为副本')
 await frame.getByRole('dialog',{name:'保存拆分后的 PDF'}).getByRole('button',{name:'保存拆分文件',exact:true}).click()
 await expect(assistant.getByText('已保存两个副本',{exact:true})).toBeAttached({timeout:30000})
 const files=(await f.files.listFiles(f.alice.token)).files
 assert.equal(files.length,4)
 for(const [part,widths] of [[1,[400,710]],[2,[600]]]){
  const copy=files.find(entry=>entry.name===`replace-source-${part}.pdf`)
  assert.ok(copy)
  const saved=(await f.files.openFile(f.alice.token,copy.id)).file
  const document=await PDFDocument.load(await f.files.readFile(f.alice.token,copy.id,saved.revision))
  assert.deepEqual(document.getPages().map(value=>value.getWidth()),widths)
  assert.deepEqual(staticFills(document),part===1?[newFill]:[{...retained,pageIndex:0}])
 }
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,replaced.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,replaced.revision),bytes)
 assert.equal((await f.files.openFile(f.alice.token,workspaceReplacement.fileId)).file.revision,workspaceReplacement.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,workspaceReplacement.fileId,workspaceReplacement.revision),replacementBytes)
 recordVerifiedOfficeEffect('pdf','replace_pages')
 recordVerifiedOfficeEffect('pdf','split_pdf')
})
