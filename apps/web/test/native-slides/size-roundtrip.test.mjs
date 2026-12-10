import test from 'node:test'
import {createHash,randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createServer} from 'node:https'
import {fileURLToPath} from 'node:url'
import {expect} from '@playwright/test'
import JSZip from 'jszip'
import {PNG} from 'pngjs'
import UTIF from 'utif2'
import {traceSlidesAssistantSend} from '../helpers/slides-assistant-send.mjs'
import {officeBrowserAsset} from '../helpers/office-browser-assets.mjs'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {createWorkspaceService} from '../../server/src/modules/workspace/service.ts'
import {password} from '../helpers/identity.mjs'
import {buildLocalApp} from '../../server/src/app.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'

async function openPresentation(t,original,{workspace=false,sourceName='size-roundtrip.pptx',assistantCatalog={entries:[]},beforeNativeOpen,wrapNativeSession}={}){
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-slides-size-'))
 let app,server,browser
 t.after(async()=>{await browser?.close();await app?.close();if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}await rm(directory,{recursive:true,force:true})})
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost'],{stdio:'pipe'})
 server=createServer({key:await readFile(join(directory,'key.pem')),cert:await readFile(join(directory,'cert.pem'))},(req,res)=>app.routing(req,res))
 server.on('upgrade',(req,socket,head)=>app.server.emit('upgrade',req,socket,head))
 await new Promise(resolve=>server.listen(Number(process.env.DYOFFICE_TEST_SLIDES_PORT??4252),'127.0.0.1',resolve))
 const origin=`https://127.0.0.1:${server.address().port}`
 const f=await fileFixture(t,{origin,buildApp:false})
 await f.preferences.update(f.alice.token,{language:'en',autoSave:false,showAssistant:true})
 original??=await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url))
 const file=await importFile(f,f.alice.token,original,sourceName),id=file.file.fileId
 // Real native parser in a child process; unsafeTestOnly does not certify OS sandboxing.
 const slidesHost={async openSession(input){
  await beforeNativeOpen?.()
  const handle=await openIsolatedPptxSession({fileId:input.fileId,revision:input.revision,bytes:input.bytes},{timeoutMs:60000,unsafeTestOnly:true})
  return wrapNativeSession?wrapNativeSession(handle):handle
 }}
 app=await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,slidesHost,...(workspace?{localShellDirectory:officeBrowserAsset('local-shell')}:{}),nativeSlidesDirectory:process.env.DYOFFICE_TEST_SLIDES_DIST??fileURLToPath(new URL('../../dist-slides/',import.meta.url))})
 browser=await launchTestBrowser()
 const context=await browser.newContext({ignoreHTTPSErrors:true,acceptDownloads:true,viewport:{width:1440,height:1100}}),page=await context.newPage(),errors=[]
 const responses=[]
 page.on('response',response=>{if(response.url().includes('/api/v1/files/'))responses.push([response.status(),response.url()])})
 page.on('pageerror',error=>errors.push(error.message))
 const challenge=await(await context.request.get(origin+'/api/v1/auth/csrf')).json()
 assert.equal((await context.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':challenge.csrfToken},data:{username:'alice',password}})).status(),200)
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:assistantCatalog}))
 if(workspace){
  await page.goto(origin)
  return {page,f,id,file,original}
 }
 await page.goto(`${origin}/native-pptx/?fileId=${id}`)
 await expect(page.locator('.app-main')).toBeVisible({timeout:45_000})
 return {page,f,id,file,original,errors,responses}
}

test('reloading PowerPoint while its native worker starts still opens the deck',{timeout:90_000},async t=>{
 const entered=Promise.withResolvers(),gate=Promise.withResolvers()
 try{
  const {page}=await openPresentation(t,undefined,{beforeNativeOpen(){entered.resolve();return gate.promise}})
  await entered.promise
  const requested=page.waitForRequest(request=>request.url().endsWith('/slides/open'))
  await Promise.all([requested,page.reload({waitUntil:'domcontentloaded'})])
  gate.resolve()
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
  await expect(page.getByRole('button',{name:'File',exact:true})).toBeEnabled()
 }finally{gate.resolve()}
})

test('actual Ribbon size plus mounted link, run link, animation and chart APIs survive download and reopen',{timeout:120_000},async t=>{
 const {page,f,id,file,original,errors,responses}=await openPresentation(t)
 await page.getByRole('button',{name:'File',exact:true}).click()
 await page.getByRole('group',{name:'File',exact:true}).getByRole('button',{name:/^Print/}).click()
 const printDialog=page.getByRole('dialog',{name:'Print',exact:true})
 await expect(printDialog).toBeVisible()
 await expect(printDialog.getByRole('group',{name:'Printer',exact:true})).toHaveCount(0)
 await printDialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await page.keyboard.press('ControlOrMeta+p')
 await expect(printDialog).toBeVisible()
 await printDialog.getByRole('radio',{name:'Current slide',exact:true}).check()
 const printPreview=printDialog.frameLocator('iframe[title="Print"]')
 await expect(printPreview.locator('.page img')).toBeVisible()
 await page.evaluate(()=>{
  const append=document.body.append
  document.body.append=function(...children){
   for(const frame of children){
    if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
    frame.addEventListener('load',()=>{
     const target=frame.contentWindow
     const browserPrint=target.print.bind(target)
     target.print=()=>{
      const images=[...target.document.querySelectorAll('.page img')]
      window.printedSlides={title:target.document.title,widths:images.map(image=>image.naturalWidth)}
      browserPrint()
     }
    },{capture:true,once:true})
   }
   return append.apply(this,children)
  }
 })
 await printDialog.getByRole('button',{name:'Print',exact:true}).click()
 await expect(printDialog).toBeHidden()
 const printed=await page.evaluate(()=>window.printedSlides)
 assert.equal(printed?.title,'size-roundtrip')
 assert.equal(printed.widths.length,1)
 assert.ok(printed.widths[0]>0)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 const draftNotes='Manual Save As speaker notes'
 const workspace=createWorkspaceService(f.transactions)
 const presentationFolder=await workspace.createFolder(f.alice.token,{name:'Presentations',parentId:null})
 const sourceFolder=await workspace.createFolder(f.alice.token,{name:'Drafts',parentId:null})
 await workspace.moveFile(f.alice.token,id,{folderId:sourceFolder.id})
 assert.equal(await page.evaluate(text=>window.slidesApi.setNotes({slideIndex:0,text}),draftNotes),true)
 await page.getByRole('button',{name:'File',exact:true}).click()
 const saveAs=page.getByRole('group',{name:'File',exact:true}).getByRole('button',{name:/^Save As/})
 await expect(saveAs).toBeEnabled()
 await saveAs.click()
 const confirmation=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 const copyName=confirmation.getByRole('textbox',{name:'File name'})
 await expect(copyName).toHaveValue('size-roundtrip.pptx')
 await confirmation.getByRole('button',{name:'Cancel',exact:true}).click()
 await expect(confirmation).toHaveCount(0)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,1)
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await copyName.fill('Manual presentation copy')
 const location=confirmation.getByRole('combobox',{name:'Folder',exact:true})
 await expect(location).toHaveValue(sourceFolder.id)
 await location.selectOption(presentationFolder.id)
 const copyEvents=[]
 function record(request,outcome){
  const path=new URL(request.url()).pathname
  const phase=path.endsWith('/slides/export')?'export'
   :path.endsWith('/files/uploads')?'prepare'
   :path.endsWith('/content')?'content'
   :path.endsWith('/finish')?'finish'
   :path.includes('/revisions/')?'revision'
   :path.startsWith('/api/v1/auth/')?'auth':undefined
  if(phase)copyEvents.push([phase,outcome])
 }
 const started=request=>record(request,'started')
 const answered=response=>record(response.request(),response.status())
 const failed=request=>record(request,'failed')
 page.on('request',started).on('response',answered).on('requestfailed',failed)
 try{
  await confirmation.getByRole('button',{name:'Save copy',exact:true}).click()
  await expect(page.getByText('Saved copy: Manual presentation copy.pptx',{exact:true})).toBeVisible({timeout:30000})
 }catch(error){
  t.diagnostic('PowerPoint Save As requests '+JSON.stringify(copyEvents))
  throw error
 }finally{
  page.off('request',started).off('response',answered).off('requestfailed',failed)
 }
 const manualCopy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Manual presentation copy.pptx')
 assert.ok(manualCopy)
 assert.ok((await workspace.listFiles(f.alice.token,{folderId:presentationFolder.id})).files.some(item=>item.id===manualCopy.id))
 const manualZip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,manualCopy.id,manualCopy.revision))
 const notesXml=await Promise.all(manualZip.file(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map(part=>part.async('string')))
 assert.ok(notesXml.some(xml=>xml.includes(draftNotes)))
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 const assistantNotice=page.getByRole('complementary',{name:'Document notifications'}).getByRole('status')
 await expect(assistantNotice.filter({hasText:'No model is available for AI assistant.'})).toBeVisible()
 for(const name of ['AI 助手','AI Beautify','AI Fact Check','AI Image']){
  await expect(page.getByRole('button',{name,exact:true})).toBeDisabled()
 }
 await page.getByRole('button',{name:'Design',exact:true}).click()
 await page.getByRole('button',{name:'Slide Size',exact:true}).click()
 const resizeView=page.waitForResponse(response=>response.url().endsWith('/slides/slides')&&response.status()===200)
 await page.getByRole('button',{name:'Standard (4:3)',exact:true}).click()
 await (await resizeView).finished()
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
 await expect.poll(()=>page.evaluate(()=>window.slidesApi.getSlideSize())).toEqual({cx:9144000,cy:6858000})
 const link={kind:'url',url:'https://example.com/slides-roundtrip'}
 const animation={sourceId:'e_904989a1',effect:'fade',trigger:'onClick',durationMs:650,delayMs:100}
 // Exercise the actual mounted Web API and HTTP/native chain; this is not a model/Harness run.
 const applied=await page.evaluate(async({link,animation})=>{
  if(!await window.slidesApi.addBlankSlide({sourceIndex:1,fitWidthPx:960}))throw Error('third slide insert failed')
  const text=await window.slidesApi.editText({slideIndex:0,sourceId:animation.sourceId,paragraphs:[{runs:[
   {text:'Overview ',link:null,redact:null},
   {text:'Jump to slide three',link:{kind:'slide',slideIndex:2},redact:null},
  ]}]})
  const linked=await window.slidesApi.setLink({slideIndex:0,sourceId:animation.sourceId,target:link})
  const animated=await window.slidesApi.setAnimations({slideIndex:0,items:[animation]})
  const [savedLink,animations,runLinks]=await Promise.all([window.slidesApi.getLink(0,animation.sourceId),window.slidesApi.getAnimations(0),window.slidesApi.getRunLinks(0)])
  return {text:!!text,linked:!!linked,animated,link:savedLink,animations,runLinks}
 },{link,animation})
 const withoutSourceIds=links=>links.map(({sourceId,...rest})=>rest)
 const expectedRuns=[{paraIndex:0,runIndex:1,target:{kind:'slide',slideIndex:2}}]
 assert.equal(applied.text,true);assert.equal(applied.linked,true);assert.equal(applied.animated,true);assert.deepEqual(applied.link,link)
 assert.deepEqual(withoutSourceIds(applied.runLinks),expectedRuns)
 assert.equal(applied.animations[0].durationMs,650)
 const chartRead=await page.evaluate(async()=>{
  const added=await window.slidesApi.addChart({slideIndex:0,kind:'bar',title:'Before',categories:['Q1','Q2'],series:[{name:'Sales',values:[8,12]}],xPx:20,yPx:20,wPx:300,hPx:180,fitWidthPx:960})
  if(!added)throw Error('chart insert failed')
  const before=await window.slidesApi.getChartData(0,added.sourceId)
  const schemes=await window.slidesApi.getChartColorSchemes()
  const edited=await window.slidesApi.editChart({slideIndex:0,sourceId:added.sourceId,title:'Revenue',series:[{name:'Sales',values:[42,64]}],colorScheme:'mono-accent1'})
  if(!edited)throw Error('chart edit failed')
  return {before,schemes,after:await window.slidesApi.getChartData(0,edited.sourceId)}
 })
 assert.equal(chartRead.before.title,'Before');assert.equal(chartRead.schemes.length,9)
 assert.equal(chartRead.after.title,'Revenue');assert.deepEqual(chartRead.after.series,[{name:'Sales',values:[42,64]}])
 const picture = PNG.sync.write(new PNG({width:160,height:90}))
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 const picker = page.waitForEvent('filechooser',{timeout:5000})
 await page.getByRole('button',{name:'Pictures',exact:true}).click()
 const pictureResponse = page.waitForResponse(response=>response.url().endsWith('/slides/media')&&response.status()===200)
 await (await picker).setFiles({name:'local-picture.png',mimeType:'image/png',buffer:picture})
 const insertedPicture = await (await pictureResponse).json()
 const pictureId = insertedPicture.created[0].id
 const pictureNode = insertedPicture.slide.nodes.find(node=>node.type==='picture'&&node.sourceId===pictureId)
 assert.ok(pictureNode)
 await expect.poll(()=>page.evaluate(async sourceId=>(await window.slidesApi.getRenderSlides())[0].nodes.some(node=>node.sourceId===sourceId),pictureId)).toBe(true)
 const replacement = PNG.sync.write(new PNG({width:90,height:160}))
 const replacedPicture = await page.evaluate(async ({sourceId,base64}) => {
  const slide = await window.slidesApi.replacePictureBytes({slideIndex:0,sourceId,base64,ext:'png'})
  return slide?.nodes.find(node=>node.type==='picture'&&node.sourceId===sourceId)
 },{sourceId:pictureId,base64:replacement.toString('base64')})
 assert.ok(replacedPicture)
 assert.deepEqual(replacedPicture.box,pictureNode.box)
 assert.match(replacedPicture.dataUrl,/^data:image\/png;base64,/)
 const tiffPixels = new Uint8Array(20*12*4)
 for(let i=0;i<tiffPixels.length;i+=4)tiffPixels.set([200,100,50,255],i)
 const tiff = Buffer.from(UTIF.encodeImage(tiffPixels,20,12))
 await expect(page.locator('.ribbon-tab-context.active')).toBeVisible()
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 const [tiffPicker] = await Promise.all([
  page.waitForEvent('filechooser',{timeout:5000}),
  page.getByRole('button',{name:'Pictures',exact:true}).click(),
 ])
 const [tiffUpload] = await Promise.all([
  page.waitForResponse(response=>response.url().endsWith('/slides/media')),
  tiffPicker.setFiles({name:'local-picture.tiff',mimeType:'image/tiff',buffer:tiff}),
 ])
 assert.equal(tiffUpload.status(),200,'native picture upload must accept the selected TIFF')
 const tiffResult = await tiffUpload.json()
 const tiffPicture = tiffResult.slide.nodes.find(node=>node.type==='picture'&&node.sourceId===tiffResult.created[0].id)
 assert.match(tiffPicture.dataUrl,/^data:image\/png;base64,/)
 const preview = PNG.sync.read(Buffer.from(tiffPicture.dataUrl.split(',')[1],'base64'))
 assert.deepEqual([preview.width,preview.height,...preview.data.subarray(0,4)],[20,12,200,100,50,255])
 const bmp = Buffer.alloc(70)
 bmp.write('BM')
 bmp.writeUInt32LE(bmp.length,2)
 bmp.writeUInt32LE(54,10)
 bmp.writeUInt32LE(40,14)
 bmp.writeInt32LE(2,18)
 bmp.writeInt32LE(2,22)
 bmp.writeUInt16LE(1,26)
 bmp.writeUInt16LE(24,28)
 for(const offset of [56,59,64,67])bmp[offset]=255
 const insertTab = page.getByRole('button',{name:'Insert',exact:true})
 if (!(await insertTab.evaluate(tab=>tab.classList.contains('active')))) await insertTab.click()
 const [bmpPicker] = await Promise.all([
  page.waitForEvent('filechooser',{timeout:5000}),
  page.getByRole('button',{name:'Pictures',exact:true}).click(),
 ])
 assert.match(await bmpPicker.element().getAttribute('accept'),/\.bmp/)
 const [bmpUpload] = await Promise.all([
  page.waitForResponse(response=>response.url().endsWith('/slides/media')),
  bmpPicker.setFiles({name:'local-picture.bmp',mimeType:'image/bmp',buffer:bmp}),
 ])
 assert.equal(bmpUpload.status(),200)
 const bmpResult = await bmpUpload.json()
 const bmpPicture = bmpResult.slide.nodes.find(node=>node.type==='picture'&&node.sourceId===bmpResult.created[0].id)
 assert.equal(bmpPicture.dataUrl,`data:image/bmp;base64,${bmp.toString('base64')}`)
 assert.deepEqual(await page.evaluate(async url=>{
  const image=new Image()
  image.src=url
  await image.decode()
  const canvas=document.createElement('canvas')
  canvas.width=image.naturalWidth;canvas.height=image.naturalHeight
  const context=canvas.getContext('2d')
  context.drawImage(image,0,0)
  return [canvas.width,canvas.height,...context.getImageData(0,0,1,1).data]
 },bmpPicture.dataUrl),[2,2,255,0,0,255])
 const openMaster = async () => {
  await page.getByRole('button',{name:'View',exact:true}).click()
  await page.getByRole('button',{name:'Slide Master',exact:true}).click()
  await expect(page.locator('.master-view')).toBeVisible()
 }
 await openMaster()
 await page.locator('.master-view').getByRole('button',{name:'Text Box',exact:true}).click()
 const stage = await page.locator('.master-stage .stage-rel').boundingBox()
 assert.ok(stage)
 await page.mouse.move(stage.x+35,stage.y+48)
 await page.mouse.down()
 await page.mouse.move(stage.x+410,stage.y+105,{steps:6})
 await page.mouse.up()
 const editor = page.locator('.master-view .slide-text-editor')
 await expect(editor).toBeVisible()
 await editor.fill('CanvasMasterText')
 const masterEdit = page.waitForResponse(response=>response.url().endsWith('/slides/master-edit')&&response.status()===200)
 await editor.press('Control+Enter')
 assert.match(await (await masterEdit).text(),/CanvasMasterText/)
 await page.getByRole('button',{name:'Close Master View',exact:true}).click()
 await expect(page.locator('.master-view')).toHaveCount(0)
 const downloadPromise=page.waitForEvent('download',{timeout:15000}).catch(async error=>{throw Error(`${error.message}; body=${(await page.locator('body').innerText()).slice(0,1800)}; requests=${JSON.stringify(responses)}; bridgeDirty=${await page.evaluate(()=>window.slidesApi.isDirty())}; head=${(await f.files.openFile(f.alice.token,id)).file.revision}`)})
 await page.locator('.ribbon-tab-file').click()
 await page.locator('.dyoffice-slides-download').click()
 const download=await downloadPromise,downloaded=await readFile(await download.path())
 const current=await f.files.openFile(f.alice.token,id)
 assert.notEqual(current.file.revision,file.file.revision)
 assert.deepEqual(downloaded,await f.files.readFile(f.alice.token,id,current.file.revision))
 const archive=await JSZip.loadAsync(downloaded)
 const masters = await Promise.all(archive.file(/^ppt\/slideMasters\/slideMaster\d+\.xml$/).map(entry=>entry.async('string')))
 assert.ok(masters.some(xml=>xml.includes('CanvasMasterText')))
 const media = await Promise.all(archive.file(/^ppt\/media\/[^/]+\.png$/).map(entry=>entry.async('nodebuffer')))
 assert.ok(media.some(bytes=>bytes.equals(replacement)))
 const tiffMedia = await Promise.all(archive.file(/^ppt\/media\/[^/]+\.tiff?$/).map(entry=>entry.async('nodebuffer')))
 assert.ok(tiffMedia.some(bytes=>bytes.equals(tiff)))
 const bmpMedia = await Promise.all(archive.file(/^ppt\/media\/[^/]+\.bmp$/).map(entry=>entry.async('nodebuffer')))
 assert.ok(bmpMedia.some(bytes=>bytes.equals(bmp)))
 assert.match(await archive.file('ppt/presentation.xml').async('string'),/<p:sldSz[^>]*cx="9144000"[^>]*cy="6858000"/)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.unroute('**/api/v1/ai/catalog')
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({status:503,json:{message:'provider diagnostic must stay private'}}))
 await page.reload()
 await expect(page.locator('.app-main')).toBeVisible({timeout:45_000})
 await expect(assistantNotice.filter({hasText:'AI assistant failed to load.'})).toBeVisible()
 await expect(assistantNotice.filter({hasText:'provider diagnostic must stay private'})).toHaveCount(0)
 await expect.poll(()=>page.evaluate(()=>window.slidesApi.getSlideSize())).toEqual({cx:9144000,cy:6858000})
 const reloaded=await page.evaluate(async pictureData=>{
  const slides=await window.slidesApi.getRenderSlides(),chart=slides[0].nodes.find(node=>node.type==='chart')
  return {links:await window.slidesApi.getSlideLinks(0),runLinks:await window.slidesApi.getRunLinks(0),animations:await window.slidesApi.getAnimations(0),chart:await window.slidesApi.getChartData(0,chart.sourceId),schemes:await window.slidesApi.getChartColorSchemes(),pictures:pictureData.every(data=>slides[0].nodes.some(node=>node.type==='picture'&&node.dataUrl===data))}
 },[replacedPicture.dataUrl,tiffPicture.dataUrl,bmpPicture.dataUrl])
 assert.deepEqual(reloaded.chart,chartRead.after);assert.deepEqual(reloaded.schemes,chartRead.schemes)
 assert.ok(reloaded.pictures)
 assert.ok(reloaded.links.some(item=>item.target.url===link.url))
 assert.deepEqual(withoutSourceIds(reloaded.runLinks),expectedRuns)
 assert.deepEqual(reloaded.animations.map(({sourceId,targetName,...item})=>item),[{effect:'fade',trigger:'onClick',durationMs:650,delayMs:100}])
 const glyph=await page.evaluate(async sourceId=>{
  const [slide]=await window.slidesApi.getRenderSlides()
  const node=slide.nodes.find(node=>node.sourceId===sourceId)
  if(!node?.text)throw Error('linked text node is missing')
  for(const line of node.text.lines){
   const run=line.runs.find(run=>run.link==='slide:2'&&run.widthPx>0)
   if(run)return {
    x:(node.box.x+node.text.insets.l+run.x+run.widthPx/2)/slide.widthPx,
    y:(node.box.y+node.text.insets.t+line.top+line.height/2)/slide.widthPx,
   }
  }
  throw Error('linked glyph is missing')
 },reloaded.runLinks[0].sourceId)
 // A later slide's animation request can still be in flight when the first slide is ready.
 let releaseLater
 const laterAnimations=new Promise(resolve=>{releaseLater=resolve})
 const laterRead=page.waitForRequest(request=>request.url().endsWith('/slides/animations')&&request.postDataJSON().index===1)
 await page.route('**/slides/animations',async route=>{
  if(route.request().postDataJSON().index===1)await laterAnimations
  await route.continue()
 })
 await page.clock.install()
 await page.keyboard.press('F5')
 const show=page.locator('.slideshow')
 try{
  await laterRead
  await expect(show.locator('.ss-counter')).toHaveText('1 / 3')
  await page.keyboard.press('ArrowRight')
  await page.clock.runFor(800)
  await expect(show.locator('.ss-counter')).toHaveText('1 / 3')
 }finally{releaseLater()}
 const slideSurface=show.locator('.ss-frame > div').first()
 await expect.poll(async()=>{
  const box=await slideSurface.boundingBox()
  await page.mouse.move(box.x+glyph.x*box.width,box.y+glyph.y*box.width)
  return slideSurface.evaluate(node=>node.style.cursor)
 }).toBe('pointer')
 await page.mouse.down()
 await page.mouse.up()
 await expect(show.locator('.ss-counter')).toHaveText('3 / 3')
 await page.keyboard.press('Escape')
 await expect(show).toHaveCount(0)
 await page.unroute('**/api/v1/ai/catalog')
 await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[{id:'mock',label:'Naming model'}],defaultId:'mock'}}))
 const namingRequests=[]
 await page.route('**/api/v1/ai/turns',route=>{
  namingRequests.push(route.request().postDataJSON())
  return route.fulfill({contentType:'text/event-stream',body:'event: delta\ndata: {"text":"Draft Revenue.pptx"}\n\nevent: done\ndata: {}\n\n'})
 })
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect(page.locator('button.rb-big.ai-entry').filter({hasText:'AI 助手'})).toBeEnabled()
 const copyNote='Unsaved notes belong to the copy'
 assert.equal(await page.evaluate(text=>window.slidesApi.setNotes({slideIndex:0,text}),copyNote),true)
 async function chooseCopyName(name){
  await page.locator('.ribbon-tab-file').click()
  await page.getByRole('button',{name:'Name with AI…',exact:true}).click()
  const confirmation=page.getByRole('dialog',{name:'Save a copy to your workspace'})
  const input=confirmation.getByRole('textbox',{name:'File name'})
  await expect(input).toHaveValue('Draft Revenue.pptx')
  if(name!==null)await input.fill(name)
  await confirmation.getByRole('button',{name:name===null?'Cancel':'Save copy'}).click()
  await expect(confirmation).toHaveCount(0)
 }
 await chooseCopyName(null)
 assert.equal((await f.files.listFiles(f.alice.token)).files.length,2)
 await chooseCopyName('Reviewed Revenue')
 await expect.poll(async()=>(await f.files.listFiles(f.alice.token)).files.length).toBe(3)
 const copy=(await f.files.listFiles(f.alice.token)).files.find(item=>item.name==='Reviewed Revenue.pptx')
 assert.ok(copy)
 const copyArchive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,copy.id,copy.revision))
 assert.ok((await Promise.all(copyArchive.file(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map(item=>item.async('string')))).some(xml=>xml.includes(copyNote)))
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,current.file.revision)
 assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),true)
 assert.equal(namingRequests.length,2)
 for(const {modelId,request} of namingRequests){
  assert.equal(modelId,'mock');assert.equal(request.format,'pptx');assert.deepEqual(request.tools,[])
  assert.ok(request.messages[0].text.includes('Overview'))
 }
 assert.deepEqual(errors,[],JSON.stringify(responses.filter(([status])=>status>=400)))
})

test('PowerPoint Save As refreshes the workspace folder while keeping the source open',{timeout:90000},async t=>{
 const {page,f,id,file,original}=await openPresentation(t,undefined,{workspace:true})
 await page.getByRole('treeitem',{name:/个人文件|My files/i}).first().click()
 await page.locator('.recent-row').getByText('size-roundtrip.pptx',{exact:true}).click()
 const frame=page.frameLocator('iframe[data-document-id="'+id+'"]')
 await expect(frame.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const sourceName='Revised presentation.pptx'
 await page.getByRole('tab',{name:'size-roundtrip.pptx',exact:true}).dblclick()
 const rename=page.locator('.tab-rename-input')
 await rename.fill('Revised presentation')
 await rename.press('Enter')
 await expect(page.getByRole('tab',{name:sourceName,exact:true})).toBeVisible()
 const note='Only the workspace copy contains these notes'
 assert.equal(await frame.locator('body').evaluate((_,note)=>window.slidesApi.setNotes({slideIndex:0,text:note}),note),true)
 await frame.getByRole('button',{name:'File',exact:true}).click()
 await frame.getByRole('group',{name:'File',exact:true}).getByRole('button',{name:/^Save As/}).click()
 const dialog=frame.getByRole('dialog',{name:'Save a copy to your workspace'})
 const name='Board review.pptx'
 const filename=dialog.getByRole('textbox',{name:'File name'})
 await expect(filename).toHaveValue(sourceName)
 await filename.fill(name)
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 await expect(frame.getByText('Saved copy: '+name,{exact:true})).toBeVisible()
 await expect(page.getByRole('tab',{name:sourceName,exact:true})).toHaveAttribute('aria-selected','true')
 const copyRow=page.locator('.recent-row').getByText(name,{exact:true})
 await expect(copyRow).toBeAttached()
 const copy=(await f.files.listFiles(f.alice.token)).files.find(entry=>entry.name===name)
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,copy.id,copy.revision))
 assert.ok((await zip.file('ppt/notesSlides/notesSlide1.xml').async('string')).includes(note))
 await page.getByRole('tab',{name:'首页',exact:true}).click()
 await copyRow.click()
 const reopened=page.frameLocator('iframe[data-document-id="'+copy.id+'"]')
 await expect(reopened.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await reopened.locator('body').evaluate(()=>window.slidesApi.getNotes(0)),note)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint downloads a displaced draft with its full notes under a portable filename',{timeout:90000},async t=>{
 const stem='报'.repeat(80)+'📈'
 const reading=Promise.withResolvers(),release=Promise.withResolvers()
 let delayNotes=false
 const {page,f,id,file,original}=await openPresentation(t,undefined,{sourceName:stem+'季度.pptx',wrapNativeSession(handle){
  return {...handle,async notes(...args){
   const result=await handle.notes(...args)
   if(delayNotes){delayNotes=false;reading.resolve();await release.promise}
   return result
  }}
 }})
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const savedNotes=await page.evaluate(()=>window.slidesApi.getNotes(0))
 const note='These notes belong to the displaced editor'
 assert.equal(await page.evaluate(note=>window.slidesApi.setNotes({slideIndex:0,text:note}),note),true)
 const successor=await page.context().newPage()
 const notifiedHeads=[]
 successor.on('websocket',socket=>{
  if(new URL(socket.url()).pathname!=='/realtime')return
  socket.on('framereceived',({payload})=>{
   const message=JSON.parse(payload.toString())
   if(message.type==='file-event')notifiedHeads.push(message.fileEvent.headRevision)
  })
 })
 await successor.goto(page.url())
 const takeover=successor.locator('.dyoffice-slides-takeover')
 await expect(takeover).toBeEnabled()
 delayNotes=true
 const oldRead=page.evaluate(()=>window.slidesApi.getNotes(0).then(()=>true,()=>false))
 try{
  await reading.promise
  const [response]=await Promise.all([successor.waitForResponse(r=>r.url().endsWith('/lease/takeover')),takeover.click()])
  assert.equal(response.status(),200)
 }finally{release.resolve()}
 assert.equal(await oldRead,false)
 await expect(successor.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await successor.evaluate(()=>window.slidesApi.getNotes(0)),savedNotes)
 const successorNote='Notes saved by the new editor'
 const field=successor.locator('.notes-pane textarea')
 await field.fill(successorNote)
 await field.press('Control+s')
 const head=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(head,{timeout:20000}).not.toBe(file.file.revision)
 const savedRevision=await head()
 await Promise.all([
  expect.poll(()=>notifiedHeads,{timeout:15000}).toContain(savedRevision),
  expect(page.getByText('A different saved version is available. Your draft is preserved.',{exact:true})).toBeVisible({timeout:15000}),
 ])
 const recover=page.getByRole('button',{name:'Download PPTX draft',exact:true})
 await expect(recover).toBeEnabled({timeout:30000})
 const [draft]=await Promise.all([
  page.waitForEvent('download'),
  page.waitForResponse(r=>r.url().endsWith('/slides/recover')).then(response=>assert.equal(response.status(),200)),
  recover.click(),
 ])
 assert.equal(draft.suggestedFilename(),stem+'-draft.pptx')
 const path=join(f.directory,draft.suggestedFilename())
 await draft.saveAs(path)
 const bytes=await readFile(path)
 const zip=await JSZip.loadAsync(bytes)
 assert.ok((await zip.file('ppt/notesSlides/notesSlide1.xml').async('string')).includes(note))
 const copy=await importFile(f,f.alice.token,bytes,'Recovered notes.pptx')
 const reopened=await page.context().newPage()
 await reopened.goto(new URL('/native-pptx/?fileId='+copy.file.fileId,page.url()).href)
 await expect(reopened.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 assert.equal(await reopened.evaluate(()=>window.slidesApi.getNotes(0)),note)
 await successor.reload()
 await expect(field).toHaveValue(successorNote,{timeout:30000})
 const latest=page.getByRole('button',{name:'Reopen latest version'})
 const prompts=[]
 const dismiss=async dialog=>{prompts.push(dialog.type());await dialog.dismiss()}
 page.once('dialog',dismiss)
 await latest.click()
 await expect(latest).toBeVisible()
 assert.deepEqual(prompts,['confirm'])
 const ordinaryReload=page.waitForEvent('dialog').then(dismiss)
 await page.evaluate(()=>{setTimeout(()=>location.reload(),0)})
 await ordinaryReload
 await expect(latest).toBeVisible()
 const accept=async dialog=>{prompts.push(dialog.type());await dialog.accept()}
 page.on('dialog',accept)
 try{
  await latest.click()
  await expect(page.locator('a[href*="revision='+savedRevision+'"][download]').first()).toBeVisible({timeout:30000})
 }finally{page.off('dialog',accept)}
 assert.deepEqual(prompts,['confirm','beforeunload','confirm'])
 assert.equal(await head(),savedRevision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint queues a source save requested during a workspace copy upload',{timeout:90000},async t=>{
 const {page,f,id,file,original}=await openPresentation(t)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const field=page.locator('.notes-pane textarea')
 const snapshot='Notes when the copy was requested',later='Later notes saved to the source'
 await field.fill(snapshot)
 const release=Promise.withResolvers(),order=[]
 await page.route('**/api/v1/uploads/*/content',async route=>{await release.promise;await route.continue()},{times:1})
 page.on('request',request=>{
  const path=new URL(request.url()).pathname
  if(path.endsWith('/finish'))order.push('finish copy')
  if(path==='/api/v1/files/'+id+'/commits')order.push('commit source')
 })
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const dialog=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 await dialog.getByRole('textbox',{name:'File name'}).fill('Copy during save')
 try{
  await Promise.all([
   page.waitForRequest('**/api/v1/uploads/*/content'),
   dialog.getByRole('button',{name:'Save copy',exact:true}).click(),
  ])
  await field.fill(later)
  await field.press('ControlOrMeta+s')
 }finally{release.resolve()}
 await expect(page.getByText('Saved copy: Copy during save.pptx',{exact:true})).toBeVisible()
 const head=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(head,{timeout:15000}).not.toBe(file.file.revision)
 assert.deepEqual(order,['finish copy','commit source'])
 const copies=(await f.files.listFiles(f.alice.token)).files.filter(item=>item.id!==id)
 assert.deepEqual(copies.map(item=>item.name),['Copy during save.pptx'])
 async function readNotes(fileId,revision){
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,fileId,revision))
  return zip.file('ppt/notesSlides/notesSlide1.xml').async('string')
 }
 const copyNotes=await readNotes(copies[0].id,copies[0].revision),sourceNotes=await readNotes(id,await head())
 assert.ok(copyNotes.includes(snapshot)&&!copyNotes.includes(later))
 assert.ok(sourceNotes.includes(later)&&!sourceNotes.includes(snapshot))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 for(const [fileId,expected] of [[copies[0].id,snapshot],[id,later]]){
  await page.goto(new URL('/native-pptx/?fileId='+fileId,page.url()).href)
  await expect(field).toHaveValue(expected,{timeout:30000})
 }
})

test('PowerPoint Save As clears a failed content upload and retries with the latest notes',{timeout:90000},async t=>{
 const {page,f,id,file,original}=await openPresentation(t)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const setNotes=text=>page.evaluate(text=>window.slidesApi.setNotes({slideIndex:0,text}),text)
 const name='Retry presentation.pptx',later='Notes edited after the failed upload'
 const saveCopy=async()=>{
  await page.keyboard.press('ControlOrMeta+Shift+s')
  const dialog=page.getByRole('dialog',{name:'Save a copy to your workspace'})
  await dialog.getByRole('textbox',{name:'File name'}).fill(name)
  await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 }
 assert.equal(await setNotes('Notes before upload'),true)
 let uploadUrl
 await page.route('**/api/v1/uploads/*/content',route=>{
  uploadUrl=route.request().url().replace(/\/content$/,'')
  return route.fulfill({status:503,json:{}})
 },{times:1})
 const cleanup=page.waitForResponse(response=>response.url()===uploadUrl&&response.request().method()==='DELETE')
 await saveCopy()
 assert.ok((await cleanup).ok())
 await expect(page.getByText('Could not save the copy. The source presentation and its unsaved changes are still intact.',{exact:true})).toBeVisible()
 assert.deepEqual((await f.files.listFiles(f.alice.token)).files.map(item=>item.id),[id])
 assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(0)),'Notes before upload')
 // The server accepted the bytes, but the returned digest identifies different content.
 await page.route('**/api/v1/uploads/*/content',async route=>{
  uploadUrl=route.request().url().replace(/\/content$/,'')
  const response=await route.fetch()
  assert.ok(response.ok())
  await route.fulfill({response,json:{...await response.json(),sha256:'0'.repeat(64)}})
 },{times:1})
 const discard=page.waitForResponse(response=>response.url()===uploadUrl&&response.request().method()==='DELETE')
 await saveCopy()
 assert.ok((await discard).ok())
 assert.deepEqual((await f.files.listFiles(f.alice.token)).files.map(item=>item.id),[id])
 assert.equal(await setNotes(later),true)
 await saveCopy()
 await expect(page.getByText('Saved copy: '+name,{exact:true})).toBeVisible()
 const copies=(await f.files.listFiles(f.alice.token)).files.filter(item=>item.id!==id)
 assert.deepEqual(copies.map(item=>item.name),[name])
 const copy=copies[0]
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,copy.id,copy.revision))
 assert.ok((await zip.file('ppt/notesSlides/notesSlide1.xml').async('string')).includes(later))
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint Save As confirms the original upload and keeps later notes in the draft',{timeout:90000},async t=>{
 const {page,f,id,file,original}=await openPresentation(t)
 const note='Notes at the time of Save As',later='Later notes in the open draft'
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const setNotes=text=>page.evaluate(text=>window.slidesApi.setNotes({slideIndex:0,text}),text)
 assert.equal(await setNotes(note),true)
 const finishes=[],writes=[]
 let receipt
 page.on('request',request=>{if(['POST','PUT'].includes(request.method()))writes.push(new URL(request.url()).pathname)})
 await page.route('**/api/v1/uploads/*/finish',async route=>{
  finishes.push(route.request().url())
  if(receipt)return route.continue()
  const response=await route.fetch()
  assert.equal(response.status(),200)
  receipt=(await response.json()).file
  await route.abort()
 })
 await page.keyboard.press('ControlOrMeta+Shift+s')
 const dialog=page.getByRole('dialog',{name:'Save a copy to your workspace'})
 await dialog.getByRole('textbox',{name:'File name'}).fill('Board review')
 await dialog.getByRole('button',{name:'Save copy',exact:true}).click()
 const confirm=page.getByRole('button',{name:'Confirm PowerPoint copy',exact:true})
 await expect(confirm).toBeVisible({timeout:10000})
 assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),false)
 await page.keyboard.press('ControlOrMeta+Shift+s')
 await expect(dialog).toHaveCount(0)
 assert.equal(await setNotes(later),true)
 assert.ok(receipt)
 await page.route('**/files/'+receipt.fileId+'/revisions/'+receipt.revision,route=>route.fulfill({status:503,json:{}}),{times:1})
 await confirm.click()
 await expect(page.getByText('Could not confirm the save yet. Keep this tab open and retry.',{exact:true})).toBeVisible()
 await confirm.click()
 await expect(page.getByText('Saved copy: Board review.pptx',{exact:true})).toBeVisible()
 await expect(confirm).toHaveCount(0)
 assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),true)
 assert.deepEqual(finishes,[finishes[0],finishes[0]])
 for(const suffix of ['/slides/export','/files/uploads','/content'])assert.equal(writes.filter(path=>path.endsWith(suffix)).length,1,suffix)
 const copies=(await f.files.listFiles(f.alice.token)).files.filter(item=>item.id!==id)
 assert.deepEqual(copies.map(({id,name,revision})=>[id,name,revision]),[[receipt.fileId,'Board review.pptx',receipt.revision]])
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,receipt.fileId,receipt.revision))
 const notes=await zip.file('ppt/notesSlides/notesSlide1.xml').async('string')
 assert.ok(notes.includes(note)&&!notes.includes(later))
 assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(0)),later)
 assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),true)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

const assistantCatalog={entries:[{id:'fixture',label:'Editor fixture'}],defaultId:'fixture'}

test('PowerPoint assistant controls stay anchored while the dock expands',{timeout:60_000},async t=>{
 const {page}=await openPresentation(t,undefined,{assistantCatalog})
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 const rail=page.getByRole('button',{name:'Expand AI assistant',exact:true})
 await expect(page.locator('.ai-panel textarea').or(rail)).toBeVisible()
 if(await rail.isVisible())await rail.click()
 const composer=page.locator('.ai-panel textarea')
 await composer.fill('Inspect the open presentation')
 // Hold the dock at an intermediate width so scroll-into-view runs during expansion.
 await page.addStyleTag({content:'.app-main > .ai-dock {width:220px;transition:none}'})
 const positions=await page.getByRole('button',{name:'Send',exact:true}).evaluate(button=>{
  const before=button.getBoundingClientRect().left
  button.scrollIntoView({inline:'nearest',block:'nearest',behavior:'instant'})
  return [before,button.getBoundingClientRect().left]
 })
 assert.equal(positions[1],positions[0])
})

test('PowerPoint assistant remembers resized widths separately for accounts in the same browser',{timeout:120_000},async t=>{
 const {page,f,id,original}=await openPresentation(t,undefined,{assistantCatalog})
 const bobFile=await importFile(f,f.bob.token,original,'bob.pptx')
 await f.preferences.update(f.bob.token,{language:'en',showAssistant:true})
 const context=page.context(),origin=new URL(page.url()).origin
 const aliceCookie=(await context.cookies(origin)).find(cookie=>cookie.name==='__Host-dyoffice-session')
 assert.ok(aliceCookie)
 const handle=page.getByRole('separator',{name:'Resize AI assistant'})
 async function showAssistant(){
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
  const rail=page.getByRole('button',{name:'Expand AI assistant',exact:true})
  await expect(handle.or(rail)).toBeVisible({timeout:30_000})
  if(await rail.isVisible())await rail.click()
 }
 async function openAs(token,fileId){
  await page.goto('about:blank')
  await context.addCookies([{...aliceCookie,value:token}])
  await page.goto(origin+'/native-pptx/?fileId='+fileId)
  await showAssistant()
 }
 await showAssistant()
 await expect(handle).toHaveAttribute('aria-valuenow','360')
 await handle.press('ArrowRight')
 await expect(handle).toHaveAttribute('aria-valuenow','376')
 await openAs(f.bob.token,bobFile.file.fileId)
 await expect(handle).toHaveAttribute('aria-valuenow','360')
 await handle.press('ArrowLeft')
 await expect(handle).toHaveAttribute('aria-valuenow','344')
 await openAs(aliceCookie.value,id)
 await expect(handle).toHaveAttribute('aria-valuenow','376')
 await openAs(f.bob.token,bobFile.file.fileId)
 await expect(handle).toHaveAttribute('aria-valuenow','344')
})

async function runAssistantEdits(t,page,prompt,nextTool){
 const replies=[]
 await page.route('**/api/v1/ai/turns',async route=>{
  const {messages}=route.request().postDataJSON().request
  const results=messages.flatMap(message=>message.results??[])
  if(results.length)replies.push(results.at(-1).output)
  const tool=await nextTool(replies)
  const event=tool?'tool_call':'delta'
  const data=tool?{id:'edit-'+results.length,...tool}:{text:'Edit sequence finished.'}
  return route.fulfill({contentType:'text/event-stream',body:'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\nevent: done\ndata: {}\n\n'})
 })
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 const panel=page.locator('.ai-panel'),composer=panel.locator('textarea'),rail=page.getByRole('button',{name:'Expand AI assistant',exact:true})
 await expect(composer.or(rail)).toBeVisible()
 if(await rail.isVisible())await rail.click()
 await composer.fill(prompt)
 await traceSlidesAssistantSend(t,page,prompt,async()=>{
  await panel.getByRole('button',{name:'Send',exact:true}).click()
  await expect(panel.getByText('Edit sequence finished.',{exact:true})).toBeVisible({timeout:30_000})
 })
 return replies
}

test('PowerPoint assistant receives the edited shape and font-size change after a slide move',{timeout:90_000},async t=>{
 const source=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const part='ppt/slides/slide1.xml',xml=await source.file(part).async('string')
 const title='<a:rPr/><a:t>Acceptance title</a:t>'
 assert.ok(xml.includes(title))
 source.file(part,xml.replace(title,'<a:rPr sz="1800"/><a:t>Acceptance title</a:t>'))
 const {page,f,id,file,original}=await openPresentation(t,await source.generateAsync({type:'nodebuffer'}),{assistantCatalog})
 const text='Quarterly update'
 const edit=(target,fontSize)=>({op:'setText',target,paragraphs:[{runs:[{text,fontSize}]}]})
 const target={slide:0,el:'e_904989a1'}
 const replies=await runAssistantEdits(t,page,'Retitle the first slide Quarterly update and move it to the end. Preserve the original font size.',previous=>{
  if(!previous.length)return {name:'apply_ops',input:{ops:[edit(target,12),{op:'moveSlide',target:{slide:0},to:1}]}}
  if(previous.length===1){
   const changed=/setText @(\d+)\/(\w+)/.exec(previous[0]),originalSize=/font size changed (\d+)pt → 12pt/.exec(previous[0])
   if(changed&&originalSize)return {name:'apply_ops',input:{ops:[edit({slide:Number(changed[1]),el:changed[2]},Number(originalSize[1]))]}}
  }
 })
 assert.match(replies[0],/setText @1\/e_904989a1/)
 assert.match(replies[0],/1\/e_904989a1: font size changed 18pt → 12pt/)
 assert.match(replies[1],/font size changed 12pt → 18pt/)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision,{timeout:15_000}).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const changed=await saved.file(part).async('string')
 assert.match(changed,/<a:rPr[^>]*\bsz="1800"[^>]*\/?>(?:<\/a:rPr>)?<a:t>Quarterly update<\/a:t>/)
 assert.equal(await saved.file('ppt/slides/slide2.xml').async('string'),await source.file('ppt/slides/slide2.xml').async('string'))
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 assert.deepEqual(await page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(s=>s.partPath)),['ppt/slides/slide2.xml',part])
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint assistant can correct a rejected atomic edit script using the native error',{timeout:90_000},async t=>{
 const {addElement,openPptx,savePptx}=await import('@genoffice/pptx-engine')
 const deck=await openPptx(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 addElement(deck.deck.slides[0],{kind:'line',offset:{x:3500000,y:3500000,cx:500000,cy:150000}})
 const {page,f,id,file,original}=await openPresentation(t,Buffer.from(await savePptx(deck)),{assistantCatalog})
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 const stale=await page.evaluate(()=>window.slidesApi.applyEditScript({
  slideIndex:0,fitWidthPx:960,boxes:[],edits:[{kind:'text',id:'removed-title',paragraphs:[{runs:[{text:'Unused'}]}]}],
 }))
 assert.match(stale.error,/no element "removed-title".*Available:/)
 const script=code=>({name:'execute_slide_script',input:{slideIndex:0,code}})
 const titleEdit='setText(els.find(e => e.text === "Acceptance title").id, "Revised title");'
 let afterRejection
 const replies=await runAssistantEdits(t,page,'Revise the title and label the connector if it supports text.',async previous=>{
  if(!previous.length)return script(titleEdit+' setText(els[els.length - 1].id, "Connector label");')
  if(previous.length===1){
   afterRejection=await page.evaluate(async()=>({
    dirty:await window.slidesApi.isDirty(),
    text:(await window.slidesApi.getRenderSlides())[0].nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join(''),
   }))
   if(previous[0].includes('is a connector, which cannot hold text'))return script(titleEdit)
  }
 })
 assert.match(replies[0],/op "setText": element "[^"]+" is a connector, which cannot hold text/)
 assert.match(replies[0],/Fix the script and resend it whole/)
 assert.equal(afterRejection.dirty,false)
 assert.match(afterRejection.text,/Acceptance title/)
 assert.doesNotMatch(afterRejection.text,/Revised title/)
 assert.equal(replies.length,2)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision,{timeout:15_000}).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const xml=await saved.file('ppt/slides/slide1.xml').async('string')
 assert.match(xml,/<a:t>Revised title<\/a:t>/)
 assert.doesNotMatch(xml,/Connector label/)
 const source=await JSZip.loadAsync(original)
 const connector=slide=>slide.match(/<p:cxnSp>.*?<\/p:cxnSp>/s)?.[0]
 const originalConnector=connector(await source.file('ppt/slides/slide1.xml').async('string'))
 assert.ok(originalConnector)
 assert.equal(connector(xml),originalConnector)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint ribbon formats every selected text element and undoes each command in one step',{timeout:120_000},async t=>{
 const source=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const part='ppt/slides/slide1.xml'
 const textCount=205
 const xml=await source.file(part).async('string')
 const shape=xml.match(/<p:sp>.*?<\/p:sp>/gs)[1]
 const copies=Array.from({length:textCount-1},(_,i)=>shape
  .replace(/<a:extLst>.*?<\/a:extLst>/s,'')
  .replace('id="3" name="Shape 3"','id="'+(i+3)+'" name="Shape '+(i+3)+'"')
  .replace('<a:t></a:t>','<a:t>Detail '+(i+1)+'</a:t>'))
 source.file(part,xml.replace(shape,copies.join('')))
 const {page,f,id,file,original}=await openPresentation(t,await source.generateAsync({type:'nodebuffer'}))
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const boldState=()=>page.evaluate(async()=>{
  const [slide]=await window.slidesApi.getRenderSlides()
  return slide.nodes.filter(n=>n.text).map(n=>n.text.lines.flatMap(l=>l.runs).filter(r=>r.text).every(r=>r.bold))
 })
 await expect.poll(boldState).toEqual(Array(textCount).fill(false))
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 const picker=page.waitForEvent('filechooser')
 await page.getByRole('button',{name:'Pictures',exact:true}).click()
 const png=PNG.sync.write(new PNG({width:16,height:16}))
 const upload=page.waitForResponse(r=>r.ok()&&r.url().endsWith('/slides/media'))
 await (await picker).setFiles({name:'selection.png',mimeType:'image/png',buffer:png})
 await (await upload).finished()
 await expect(page.locator('.ribbon-tab-context.active')).toBeVisible()
 await page.getByRole('button',{name:'Home',exact:true}).click()
 await page.keyboard.press('Control+a')
 await page.getByRole('button',{name:'Bold',exact:true}).click()
 await expect.poll(boldState).toEqual(Array(textCount).fill(true))
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(boldState).toEqual(Array(textCount).fill(false))
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(boldState).toEqual(Array(textCount).fill(true))

 await page.keyboard.press('Control+a')
 const textOffsets=()=>page.evaluate(async()=>{
  const [slide]=await window.slidesApi.getRenderSlides()
  return slide.nodes.filter(n=>n.text).map(n=>n.text.lines[0].runs[0].x)
 })
 const originalOffsets=await textOffsets()
 await page.getByRole('button',{name:'Paragraph',exact:true}).click()
 await page.getByRole('button',{name:'Align Right',exact:true}).click()
 await expect.poll(async()=>(await textOffsets()).every((x,i)=>x>originalOffsets[i])).toBe(true)
 const alignedOffsets=await textOffsets()
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(textOffsets).toEqual(originalOffsets)
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(textOffsets).toEqual(alignedOffsets)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const slideXml=await saved.file(part).async('string')
 const shapes=slideXml.match(/<p:sp>.*?<\/p:sp>/gs)
 assert.equal(shapes.length,textCount)
 for(const shape of shapes){
  assert.match(shape,/<a:rPr\b[^>]*\bb="1"/)
  assert.match(shape,/<a:pPr\b[^>]*\balgn="r"/)
 }
 assert.equal(await saved.file('ppt/slides/slide2.xml').async('string'),await source.file('ppt/slides/slide2.xml').async('string'))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect.poll(boldState).toEqual(Array(textCount).fill(true))
})

test('PowerPoint reports actual substitutions for Replace and Replace All and saves the displayed result',{timeout:120_000},async t=>{
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const before=['Review Review review','Review status']
 for(const [index,text] of before.entries()){
  const part=zip.file('ppt/slides/slide'+(index+1)+'.xml')
  zip.file(part.name,(await part.async('string')).replace('Acceptance title',text))
 }
 const {page,f,id,file,original}=await openPresentation(t,await zip.generateAsync({type:'nodebuffer'}))
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 const titles=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.find(node=>node.type==='text').text.lines.flatMap(line=>line.runs.map(run=>run.text)).join('')))
 await page.keyboard.press('Control+f')
 const panel=page.locator('.find-panel')
 await panel.getByRole('textbox',{name:'Find what'}).fill('Review')
 await panel.getByRole('textbox',{name:'Replace with'}).fill('Ready')
 await panel.getByRole('checkbox').check()
 await panel.getByRole('button',{name:'Replace All',exact:true}).click()
 await expect(panel.locator('.find-panel-status')).toHaveText('Replaced 3')
 await expect.poll(titles).toEqual(['Ready Ready review','Ready status'])
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(titles).toEqual(before)
 await panel.getByRole('button',{name:'Find Next',exact:true}).click()
 const single=page.waitForResponse(r=>r.ok()&&r.url().endsWith('/slides/apply')&&r.request().postDataJSON()?.ops?.[0]?.firstOnly)
 await panel.getByRole('button',{name:'Replace',exact:true}).click()
 assert.deepEqual((await (await single).json()).changed,[0])
 await expect(panel.locator('.find-panel-status')).toHaveText('Replaced 1')
 await expect.poll(titles).toEqual(['Ready Review review','Review status'])
 await panel.getByRole('checkbox').uncheck()
 await panel.getByRole('button',{name:'Replace All',exact:true}).click()
 await expect(panel.locator('.find-panel-status')).toHaveText('Replaced 3')
 const finished=['Ready Ready Ready','Ready status']
 await expect.poll(titles).toEqual(finished)
 await panel.getByRole('button',{name:'Find Next',exact:true}).click()
 await expect(panel.locator('.find-panel-status')).toHaveText('No matches found')
 assert.deepEqual(await page.evaluate(()=>window.slidesApi.findReplace({find:'Review',replace:'unused'})),{count:0,update:null})
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 await page.keyboard.press('Escape')
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 for(const [i,title] of finished.entries())assert.ok((await saved.file('ppt/slides/slide'+(i+1)+'.xml').async('string')).includes(title))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect.poll(titles).toEqual(finished)
})

test('PowerPoint hides and unhides selected thumbnails without losing page order',{timeout:180_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS(),count=200
 for(let i=1;i<=count;i++)deck.addSlide().addText('Page '+i,{x:0.5,y:0.5,w:4,h:1})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const thumbs=page.locator('.thumb')
 await expect(thumbs).toHaveCount(count,{timeout:30_000})
 const hidden=()=>page.locator('.thumb.thumb-hidden .thumb-num').allTextContents()
 const action=async(index,label)=>{
  await thumbs.nth(index).click({button:'right'})
  await page.getByText(label,{exact:true}).click()
 }

 await thumbs.first().click()
 await thumbs.nth(2).click({modifiers:['Control']})
 await action(2,'Hide Slide')
 await expect.poll(hidden).toEqual(['1','3'])
 await expect(thumbs).toHaveCount(count)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(hidden).toEqual([])
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(hidden).toEqual(['1','3'])

 await thumbs.first().click()
 await thumbs.nth(count-2).click({modifiers:['Shift']})
 await action(1,'Hide Slide')
 await expect(page.locator('.thumb.thumb-hidden')).toHaveCount(count-1)
 await thumbs.first().click()
 await thumbs.nth(2).click({modifiers:['Control']})
 await action(2,'Unhide Slide')
 const expected=Array.from({length:count-1},(_,i)=>String(i+1)).filter(n=>n!=='1'&&n!=='3')
 await expect.poll(hidden).toEqual(expected)
 await expect(thumbs).toHaveCount(count)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 for(let n=1;n<=count;n++){
  const xml=await saved.file('ppt/slides/slide'+n+'.xml').async('string')
  assert.equal(/<p:sld\b[^>]*\bshow="0"/.test(xml),expected.includes(String(n)))
  assert.ok(xml.includes('>Page '+n+'<'))
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(thumbs).toHaveCount(count,{timeout:30_000})
 await expect.poll(hidden).toEqual(expected)
 const orderedTitles=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join('')))
 assert.deepEqual(orderedTitles,Array.from({length:count},(_,i)=>'Page '+(i+1)))
})

test('PowerPoint duplicates selected thumbnails as a block after the last selected page',{timeout:180_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 const originals=Array.from({length:100},(_,i)=>'Source '+(i+1))
 for(const title of originals)deck.addSlide().addText(title,{x:0.5,y:0.5,w:4,h:1})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const thumbs=page.locator('.thumb')
 await expect(thumbs).toHaveCount(100,{timeout:30_000})
 const titles=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join('')))
 const duplicate=async index=>{
  await thumbs.nth(index).click({button:'right'})
  const applied=page.waitForResponse(r=>r.url().endsWith('/slides/apply'))
  await page.getByText('Duplicate Slide',{exact:true}).click()
  return (await applied).json()
 }
 await thumbs.nth(1).click()
 await thumbs.nth(4).click({modifiers:['Control']})
 await thumbs.nth(6).click({modifiers:['Control']})
 const scattered=await duplicate(4)
 assert.deepEqual(scattered.changed,[7,8,9])
 assert.deepEqual(scattered.created,[{slide:9,index:9,id:'s_101'},{slide:7,index:7,id:'s_102'},{slide:8,index:8,id:'s_103'}])
 const ordered=[...originals.slice(0,7),originals[1],originals[4],originals[6],...originals.slice(7)]
 await expect(thumbs).toHaveCount(103)
 await expect.poll(titles).toEqual(ordered)
 await expect(page.locator('.thumb[aria-selected="true"] .thumb-num')).toHaveText(['8','9','10'])
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('8')
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect(thumbs).toHaveCount(100)
 await expect.poll(titles).toEqual(originals)
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(titles).toEqual(ordered)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect(thumbs).toHaveCount(100)
 await thumbs.first().click()
 await thumbs.last().click({modifiers:['Shift']})
 const all=await duplicate(99)
 const copyIndexes=originals.map((_,i)=>100+i)
 assert.deepEqual(all.changed,copyIndexes)
 assert.deepEqual(all.created.map(copy=>copy.slide).sort((a,b)=>a-b),copyIndexes)
 for(const copy of all.created)assert.equal(all.order[copy.slide],'ppt/slides/slide'+copy.id.slice(2)+'.xml')
 await expect(thumbs).toHaveCount(200,{timeout:45_000})
 await expect(page.locator('.thumb[aria-selected="true"] .thumb-num')).toHaveText(
  originals.map((_,i)=>String(101+i)))
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('101')
 const doubled=[...originals,...originals]
 await expect.poll(titles).toEqual(doubled)
 const rejected=page.waitForResponse(response=>response.url().endsWith('/slides/apply'))
 await assert.rejects(()=>page.evaluate(()=>window.slidesApi.duplicateSlides({slideIndexes:[0],fitWidthPx:960})))
 assert.equal((await rejected).status(),400)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(titles).toEqual(originals)
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(titles).toEqual(doubled)
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 const tagged=all.created.find(copy=>copy.slide===149)
 const note='Notes for copy of Source 50'
 assert.equal(await page.evaluate(async({id,note})=>{
  const edited=await window.slidesApi.applyTxn({ops:[{op:'setNotes',target:{slide:id},text:note}]})
  return edited.applied
 },{id:tagged.id,note}),true)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(thumbs).toHaveCount(200,{timeout:30_000})
 await expect.poll(titles).toEqual(doubled)
 const notes=await page.evaluate(async()=>[await window.slidesApi.getNotes(49),await window.slidesApi.getNotes(149)])
 assert.deepEqual(notes,['',note])
})

test('PowerPoint deletes a large thumbnail selection in one undo step and keeps one slide when all are selected',{timeout:180_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS(),count=200
 const titles=Array.from({length:count},(_,i)=>'Slide '+(i+1))
 for(const title of titles)deck.addSlide().addText(title,{x:0.5,y:0.5,w:4,h:1})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const thumbs=page.locator('.thumb')
 const readTitles=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join('')))
 const remove=async index=>{
  await thumbs.nth(index).click({button:'right'})
  await page.getByText('Delete Slide',{exact:true}).click()
 }
 await expect(thumbs).toHaveCount(count,{timeout:30_000})
 const all=Array.from({length:count},(_,i)=>i)
 assert.equal(await page.evaluate(slideIndexes=>window.slidesApi.deleteSlides({slideIndexes}),all),null)
 await thumbs.first().click()
 await thumbs.last().click({modifiers:['Shift']})
 await page.locator('.slide-list').press('Delete')
 await expect(thumbs).toHaveCount(1,{timeout:30_000})
 await expect.poll(readTitles).toEqual([titles[0]])
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect(thumbs).toHaveCount(count,{timeout:30_000})
 await expect.poll(readTitles).toEqual(titles)

 await thumbs.nth(1).click()
 await thumbs.nth(198).click({modifiers:['Shift']})
 await thumbs.nth(8).click({modifiers:['Control']})
 await remove(1)
 const survivors=[titles[0],titles[8],titles[199]]
 await expect(thumbs).toHaveCount(3,{timeout:30_000})
 await expect.poll(readTitles).toEqual(survivors)
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('3')
 await expect(page.locator('.thumb[aria-selected="true"]')).toHaveCount(1)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(readTitles).toEqual(titles)
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(readTitles).toEqual(survivors)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 assert.deepEqual(saved.file(/^ppt\/slides\/slide\d+\.xml$/).map(entry=>entry.name).sort(),[
  'ppt/slides/slide1.xml','ppt/slides/slide200.xml','ppt/slides/slide9.xml'])
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(thumbs).toHaveCount(3,{timeout:30_000})
 await expect.poll(readTitles).toEqual(survivors)
 assert.equal(await page.evaluate(()=>window.slidesApi.deleteSlides({slideIndexes:[0,1,2]})),null)
 assert.equal(await page.evaluate(()=>window.slidesApi.deleteSlides({slideIndexes:[]})),null)
 const removed=await page.evaluate(()=>window.slidesApi.deleteSlides({slideIndexes:[1,1]}))
 assert.equal(removed.order.length,2)
 await expect.poll(readTitles).toEqual([titles[0],titles[199]])
})

test('PowerPoint drags a large scattered thumbnail selection in one undo step',{timeout:180_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS(),titles=Array.from({length:200},(_,i)=>'Slide '+(i+1))
 for(const name of ['First topic','Second topic'])deck.addSection({title:name})
 titles.forEach((title,i)=>deck.addSlide({sectionTitle:i<100?'First topic':'Second topic'}).addText(title,{x:0.5,y:0.5,w:4,h:1}))
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const thumbs=page.locator('.thumb')
 const readTitles=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join('')))
 await expect(thumbs).toHaveCount(200,{timeout:30_000})
 const sections=()=>page.evaluate(async()=>(await window.slidesApi.getSections()).map(({name,slideIndices})=>[name,slideIndices]))
 const sectionSplit=firstCount=>[
  ['First topic',Array.from({length:firstCount},(_,i)=>i)],
  ['Second topic',Array.from({length:200-firstCount},(_,i)=>i+firstCount)],
 ]
 await expect.poll(sections).toEqual(sectionSplit(100))
 await thumbs.last().click()
 await thumbs.nth(1).click({modifiers:['Shift']})
 await thumbs.nth(100).click({modifiers:['Control']})
 await expect(page.locator('.thumb[aria-selected="true"]')).toHaveCount(198)
 await thumbs.first().scrollIntoViewIfNeeded()
 const apply=page.waitForResponse(response=>response.url().endsWith('/slides/apply'))
 await thumbs.nth(1).dragTo(thumbs.first(),{targetPosition:{x:10,y:4}})
 const response=await apply
 assert.equal(response.status(),200)
 assert.equal(response.request().postDataJSON().ops.length,198)
 const ordered=[...titles.slice(1,100),...titles.slice(101),titles[0],titles[100]]
 await expect.poll(readTitles).toEqual(ordered)
 await expect.poll(sections).toEqual(sectionSplit(199))
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('198')
 await expect(page.locator('.thumb[aria-selected="true"] .thumb-num')).toHaveText(
  Array.from({length:198},(_,i)=>String(i+1)))
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(readTitles).toEqual(titles)
 await expect.poll(sections).toEqual(sectionSplit(100))
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(readTitles).toEqual(ordered)
 await expect.poll(sections).toEqual(sectionSplit(199))
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const savedRevision=await revision()
 const saved=await openIsolatedPptxSession({fileId:id,revision:savedRevision,
  bytes:await f.files.readFile(f.alice.token,id,savedRevision)},{unsafeTestOnly:true})
 try{
  const outline=await saved.outline(0)
  assert.deepEqual(outline.paths,ordered.map(title=>'ppt/slides/slide'+title.slice('Slide '.length)+'.xml'))
  assert.deepEqual(outline.sections.map(({name,slideIndices})=>[name,slideIndices]),sectionSplit(199))
 }finally{saved.close()}
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(thumbs).toHaveCount(200,{timeout:30_000})
 await expect.poll(readTitles).toEqual(ordered)
 await expect.poll(sections).toEqual(sectionSplit(199))
})

test('PowerPoint previews rounded corners during a handle drag and commits only on release',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 deck.addSlide().addShape(deck.ShapeType.roundRect,{x:2,y:1.5,w:4,h:2,fill:{color:'008844'},line:{color:'008844'}})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const surface=page.locator('.stage-rel')
 await expect(surface).toBeVisible()
 const shape=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.find(n=>n.presetGeometry==='roundRect'))
 const before=await shape()
 const stage=await surface.boundingBox()
 const width=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].widthPx)
 const scale=stage.width/width
 const {x,y,w,h}=before.box
 const point=(dx,dy)=>({x:Math.round(stage.x+(x+dx)*scale),y:Math.round(stage.y+(y+dy)*scale)})
 const center=point(w/2,h/2),start=point(before.cornerRadiusPx,0),end=point(h*0.51,0)
 const sample=point(h*0.10,h*0.10)
 const pixel=async()=>[...PNG.sync.read(await page.screenshot({clip:{...sample,width:1,height:1}})).data.slice(0,3)]
 const initial=await pixel()
 assert.deepEqual(initial,[0,136,68])
 await page.mouse.click(center.x,center.y)
 const history=page.getByRole('button',{name:'Undo',exact:true})
 await expect(history).toBeDisabled()
 const edits=[]
 page.on('request',req=>{if(req.url().endsWith('/slides/apply'))edits.push(req.postDataJSON().ops)})
 const drag=async()=>{
  await page.mouse.move(start.x,start.y)
  await page.mouse.down()
  await page.mouse.move(end.x,end.y,{steps:12})
  await expect.poll(pixel).toEqual([255,255,255])
 }
 await drag()
 assert.deepEqual(edits,[])
 assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),false)
 await page.keyboard.press('Escape')
 await page.mouse.up()
 await expect.poll(pixel).toEqual(initial)
 await expect(history).toBeDisabled()
 assert.deepEqual(edits,[])
 await drag()
 await page.mouse.up()
 await expect.poll(async()=>(await shape()).cornerRadiusPx).toBeCloseTo(h/2,0)
 assert.deepEqual(edits.map(ops=>ops.map(op=>op.op)),[['setShapeAdjust']])
 await history.click()
 await expect.poll(pixel).toEqual(initial)
 await expect(history).toBeDisabled()
 const redo=page.getByRole('button',{name:'Redo',exact:true})
 await page.mouse.click(center.x,center.y)
 await drag()
 await page.keyboard.press('Escape')
 await page.mouse.up()
 await expect.poll(pixel).toEqual(initial)
 await expect(redo).toBeEnabled()
 assert.equal(edits.length,1)
 await redo.click()
 await expect.poll(pixel).toEqual([255,255,255])
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 assert.match(await saved.file('ppt/slides/slide1.xml').async('string'),/<a:gd name="adj" fmla="val 50000"/)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(surface).toBeVisible()
 await expect.poll(async()=>(await shape()).cornerRadiusPx).toBeCloseTo(h/2,0)
 await expect.poll(pixel).toEqual([255,255,255])
})

async function shapeCanvas(page,slide,box){
 const stage=await page.locator('.stage-rel').boundingBox(),scale=stage.width/slide.widthPx
 return {
  point:(x,y)=>({x:Math.round(stage.x+(box.x+box.w*x)*scale),y:Math.round(stage.y+(box.y+box.h*y)*scale)}),
  async colorAt(point){
   const image=PNG.sync.read(await page.screenshot({clip:{...point,width:1,height:1}}))
   return [...image.data.slice(0,3)]
  },
 }
}

test('PowerPoint inserts a blank slide at the thumbnail gap and selects the new page',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Original page',{x:1,y:1,w:3,h:1})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 const thumbs=page.locator('.thumb'),rail=page.locator('.slide-list')
 const order=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>slide.partPath))
 const paths=(...numbers)=>numbers.map(n=>'ppt/slides/slide'+n+'.xml')
 async function insertAt(x,y){
  await rail.click({button:'right',position:{x,y}})
  const reply=page.waitForResponse(r=>r.url().endsWith('/slides/apply'))
  await page.locator('.ctx-menu').getByRole('button',{name:'New Slide',exact:true}).click()
  const response=await reply
  assert.equal(response.status(),200)
  return response.json()
 }
 await expect(thumbs).toHaveCount(1)
 const first=await insertAt(3,3)
 await expect.poll(order).toEqual(paths(2,1))
 await expect(page.locator('.thumb.active[aria-selected="true"] .thumb-num')).toHaveText('1')
 assert.equal(first.index,0)
 assert.deepEqual(first.changed,[0])
 assert.deepEqual(first.created,[{slide:0,index:0,id:'s_2'}])
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(order).toEqual(paths(1))
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(order).toEqual(paths(2,1))
 const railBox=await rail.boundingBox(),secondBox=await thumbs.nth(1).boundingBox()
 const middle=await insertAt(3,secondBox.y-railBox.y+2)
 await expect.poll(order).toEqual(paths(2,3,1))
 assert.equal(middle.index,1)
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('2')
 const last=await insertAt(3,railBox.height-5)
 await expect.poll(order).toEqual(paths(2,3,1,4))
 assert.equal(last.index,3)
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('4')
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const head=await revision()
 const saved=await openIsolatedPptxSession({fileId:id,revision:head,bytes:await f.files.readFile(f.alice.token,id,head)},{unsafeTestOnly:true})
 try{
  assert.deepEqual((await saved.outline(0)).paths,paths(2,3,1,4))
  const slides=await saved.renderAll(0)
  const text=slides.map(s=>s.nodes.flatMap(n=>n.text?.lines.flatMap(l=>l.runs.map(r=>r.text))??[]).join(''))
  assert.deepEqual(text,['','','Original page',''])
 }finally{saved.close()}
 await page.reload()
 await expect(page.locator('.app-main')).toBeVisible({timeout:45_000})
 await expect(thumbs).toHaveCount(4)
 await expect.poll(order).toEqual(paths(2,3,1,4))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('Summary Zoom precedes the first section in a deck with only a custom title layout',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.defineSlideMaster({title:'Company chapter',objects:[{placeholder:{options:{name:'Chapter heading',type:'title',x:1,y:1,w:7,h:1},text:''}}]})
 for(const section of ['Opening topics','Appendix'])deck.addSection({title:section})
 for(const [i,title] of ['Intro','Details','Backup'].entries()){
  deck.addSlide({masterName:'Company chapter',sectionTitle:i<2?'Opening topics':'Appendix'}).addText(title,{placeholder:'Chapter heading'})
 }
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 const thumbs=page.locator('.thumb')
 await expect(thumbs).toHaveCount(3)
 const sections=()=>page.evaluate(()=>window.slidesApi.getSections())
 const initial=await sections()
 assert.deepEqual(initial.map(s=>s.name),['Opening topics','Appendix'])
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 await page.getByRole('button',{name:'Zoom',exact:true}).click()
 await page.getByRole('button',{name:'Summary Zoom',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'Summary Zoom'})
 await expect(dialog.locator('.zoom-dlg-item[aria-pressed="true"]')).toHaveCount(2)
 await dialog.getByRole('button',{name:'Insert',exact:true}).click()
 await expect(thumbs).toHaveCount(4)
 await expect(page.locator('.thumb.active .thumb-num')).toHaveText('1')
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 await page.reload()
 await expect(page.locator('.app-main')).toBeVisible({timeout:45_000})
 await expect(thumbs).toHaveCount(4)
 const saved=await page.evaluate(async()=>{
  const slides=await window.slidesApi.getRenderSlides()
  return {order:slides.map(s=>s.partPath),pictures:slides.map(s=>s.nodes.filter(n=>n.type==='picture').length),
   targets:(await window.slidesApi.getSlideLinks(0)).map(l=>l.target.slideIndex),
   layouts:(await window.slidesApi.getLayouts()).layouts.map(l=>l.name)}
 })
 assert.deepEqual(saved.order,[4,1,2,3].map(n=>'ppt/slides/slide'+n+'.xml'))
 assert.deepEqual(saved.pictures,[2,0,0,0])
 assert.deepEqual(saved.targets,[1,3])
 assert.deepEqual(saved.layouts,['DEFAULT','Company chapter'])
 const [summary,...originalSections]=await sections()
 assert.equal(summary.name,'Summary Section')
 assert.deepEqual(summary.slideIndices,[0])
 assert.deepEqual(originalSections,initial.map(s=>({...s,slideIndices:s.slideIndices.map(i=>i+1)})))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint Summary Zoom creates a reusable Title and Content layout and links the original slides',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.layout='LAYOUT_WIDE'
 for(const color of ['FF0000','00FF00','0000FF'])deck.addSlide().background={color}
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 const thumbs=page.locator('.thumb'),layouts=()=>page.evaluate(async()=>(await window.slidesApi.getLayouts()).layouts.filter(l=>l.name==='Title and Content').map(l=>l.path))
 await expect(thumbs).toHaveCount(3)
 await expect.poll(layouts).toEqual(['builtin:titleContent'])
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 await page.getByRole('button',{name:'Zoom',exact:true}).click()
 await page.getByRole('button',{name:'Summary Zoom',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'Summary Zoom'}),items=dialog.locator('.zoom-dlg-item')
 await items.first().click()
 await items.last().click({modifiers:['Control']})
 const end=page.waitForResponse(r=>r.url().endsWith('/slides/history-batch-end'))
 await dialog.getByRole('button',{name:'Insert',exact:true}).click()
 assert.equal((await end).status(),200)
 await expect(thumbs).toHaveCount(4)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect(thumbs).toHaveCount(3)
 await expect.poll(layouts).toEqual(['builtin:titleContent'])
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect(thumbs).toHaveCount(4)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const layoutPaths=await layouts()
 assert.equal(layoutPaths.length,1)
 assert.match(layoutPaths[0],/^ppt\/slideLayouts\/slideLayout\d+\.xml$/)
 assert.match(await saved.file(layoutPaths[0]).async('string'),/name="Title and Content"/)
 const summaryXml=await saved.file('ppt/slides/slide4.xml').async('string')
 assert.match(summaryXml,/<p:ph[^>]+type="title"/)
 assert.doesNotMatch(summaryXml,/<p:ph[^>]+type="body"/)
 assert.equal((summaryXml.match(/name="Summary Zoom"/g)??[]).length,2)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(thumbs).toHaveCount(4)
 const reopened=await page.evaluate(async()=>{
  const slides=await window.slidesApi.getRenderSlides(),first=slides[0],tiles=first.nodes.filter(n=>n.type==='picture')
  return {order:slides.map(s=>s.partPath),sections:(await window.slidesApi.getSections()).map(({name,slideIndices})=>[name,slideIndices]),
   targets:(await window.slidesApi.getSlideLinks(0)).map(link=>link.target.slideIndex),
   lastTile:{x:(tiles[1].box.x+tiles[1].box.w/2)/first.widthPx,y:(tiles[1].box.y+tiles[1].box.h/2)/first.heightPx}}
 })
 assert.deepEqual(reopened.order,[4,1,2,3].map(n=>'ppt/slides/slide'+n+'.xml'))
 assert.deepEqual(reopened.sections,[['Summary Section',[0]],['Section 2',[1,2]],['Section 4',[3]]])
 assert.deepEqual(reopened.targets,[1,3])
 const first=Promise.withResolvers(),later=Promise.withResolvers()
 const requestedFirst=page.waitForRequest(r=>r.url().endsWith('/slides/run-links')&&r.postDataJSON().index===0)
 const requestedLater=page.waitForRequest(r=>r.url().endsWith('/slides/run-links')&&r.postDataJSON().index===1)
 await page.route('**/slides/run-links',async route=>{
  const {index}=route.request().postDataJSON()
  if(index===0)await first.promise
  if(index===1)await later.promise
  await route.continue()
 })
 const show=page.locator('.slideshow'),surface=show.locator('.ss-frame > div').first()
 try{
  await page.keyboard.press('F5')
  await requestedFirst
  await expect(show).toBeVisible()
  await expect(show.locator('.ss-frame')).toHaveCount(0)
  await show.click({position:{x:20,y:20}})
  first.resolve()
  await requestedLater
  await expect(show.locator('.ss-counter')).toHaveText('1 / 4')
  const bounds=await surface.boundingBox()
  await surface.click({position:{x:bounds.width*reopened.lastTile.x,y:bounds.height*reopened.lastTile.y}})
 }finally{first.resolve();later.resolve()}
 await expect(show.locator('.ss-counter')).toHaveText('4 / 4')
})

test('PowerPoint Slide Zoom keeps desktop thumbnail frames, names and presentation links',{timeout:90000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.layout='LAYOUT_WIDE'
 for(const color of ['FFFFFF','FF0000','0000FF'])deck.addSlide().background={color}
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 await expect(page.locator('.thumb')).toHaveCount(3)
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 await page.getByRole('button',{name:'Zoom',exact:true}).click()
 await page.getByRole('button',{name:'Slide Zoom',exact:true}).click()
 const picker=page.getByRole('dialog',{name:'Slide Zoom'}),items=picker.locator('.zoom-dlg-item')
 await items.nth(1).click()
 await items.nth(2).click({modifiers:['Control']})
 const closed=page.waitForResponse(r=>r.url().endsWith('/slides/history-batch-end'))
 await picker.getByRole('button',{name:'Insert',exact:true}).click()
 assert.equal((await closed).status(),200)
 const pictureCount=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.filter(n=>n.type==='picture').length)
 await expect.poll(pictureCount).toBe(2)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(pictureCount).toBe(0)
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(pictureCount).toBe(2)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const tiles=await page.evaluate(({xml,rels})=>{
  const parse=text=>new DOMParser().parseFromString(text,'application/xml')
  const relationships=new Map([...parse(rels).getElementsByTagNameNS('*','Relationship')].map(el=>[el.getAttribute('Id'),el.getAttribute('Target')]))
  const child=(el,name)=>el.getElementsByTagNameNS('*',name)[0]
  return [...parse(xml).getElementsByTagNameNS('*','pic')].map(pic=>{
   const transform=child(pic,'xfrm'),off=child(transform,'off'),ext=child(transform,'ext')
   return {name:child(pic,'cNvPr').getAttribute('name'),box:[off.getAttribute('x'),off.getAttribute('y'),ext.getAttribute('cx'),ext.getAttribute('cy')].map(n=>Number(n)/9525),
    image:relationships.get(child(pic,'blip').getAttribute('r:embed')),target:relationships.get(child(pic,'hlinkClick').getAttribute('r:id'))}
  })
 },{xml:await saved.file('ppt/slides/slide1.xml').async('string'),rels:await saved.file('ppt/slides/_rels/slide1.xml.rels').async('string')})
 assert.deepEqual(tiles.map(tile=>tile.box),[[472,262,320,180],[488,278,320,180]])
 assert.deepEqual(tiles.map(tile=>tile.name),['Slide Zoom 2','Slide Zoom 3'])
 for(const [i,tile] of tiles.entries()){
  assert.equal(join('ppt/slides',tile.target),'ppt/slides/slide'+(i+2)+'.xml')
  const png=PNG.sync.read(await saved.file(join('ppt/slides',tile.image)).async('nodebuffer'))
  const center=(Math.floor(png.height/2)*png.width+Math.floor(png.width/2))*4
  assert.deepEqual([...png.data.subarray(center,center+4)],i===0?[255,0,0,255]:[0,0,255,255])
 }
 await page.reload()
 await expect(page.locator('.thumb')).toHaveCount(3)
 await page.keyboard.press('F5')
 const show=page.locator('.slideshow'),surface=show.locator('.ss-frame > div').first()
 await expect(show.locator('.ss-counter')).toHaveText('1 / 3')
 const bounds=await surface.boundingBox(),point={x:bounds.width/2,y:bounds.height/2}
 await expect.poll(async()=>{await surface.hover({position:point});return surface.evaluate(el=>el.style.cursor)}).toBe('pointer')
 await surface.click({position:point})
 await expect(show.locator('.ss-counter')).toHaveText('3 / 3')
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint saves live slide numbers, dates and edited outlined WordArt from the ribbon',{timeout:90000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide()
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.getByRole('button',{name:'Insert',exact:true}).click()
 const date=await page.evaluate(()=>new Date().toLocaleDateString())
 for(const name of ['Slide Number','Date & Time']){
  const [response]=await Promise.all([
   page.waitForResponse(r=>r.url().endsWith('/slides/apply')),
   page.getByRole('button',{name,exact:true}).click(),
  ])
  assert.equal(response.status(),200,`inserting ${name}`)
  await response.finished()
 }
 await page.getByRole('button',{name:'WordArt',exact:true}).click()
 await page.locator('.rb-wordart-cell[data-tip="Fill: White; Outline: Orange"]').click()
 const editor=page.locator('.slide-text-editor')
 await expect(editor).toBeFocused()
 const style=await editor.locator('[data-run-container]').first().evaluate(el=>{
  const css=getComputedStyle(el)
  return {color:css.color,outline:css.webkitTextStrokeColor,width:parseFloat(css.webkitTextStrokeWidth)}
 })
 assert.equal(style.color,'rgb(255, 255, 255)')
 assert.equal(style.outline,'rgb(237, 125, 49)')
 assert.ok(style.width>0)
 await page.keyboard.type('Headline')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 const thumbs=page.locator('.thumb')
 await thumbs.first().click({button:'right'})
 await page.getByText('Duplicate Slide',{exact:true}).click()
 await expect(thumbs).toHaveCount(2)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const parts=saved.file(/^ppt\/slides\/slide\d+\.xml$/)
 assert.equal(parts.length,2)
 for(const part of parts){
  const {fields,art}=await page.evaluate(xml=>{
   const doc=new DOMParser().parseFromString(xml,'application/xml')
   const find=(node,tag)=>[...node.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/main',tag)]
   const fields=find(doc,'fld').map(el=>[el.getAttribute('type'),el.getAttribute('id'),find(el,'t')[0]?.textContent])
   const headline=find(doc,'r').find(el=>find(el,'t')[0]?.textContent==='Headline')
   const rPr=headline&&find(headline,'rPr')[0]
   const stroke=rPr&&find(rPr,'ln')[0]
   const fill=rPr&&[...rPr.children].find(el=>el.localName==='solidFill')
   return {fields,art:stroke&&fill?[stroke.getAttribute('w'),find(stroke,'srgbClr')[0]?.getAttribute('val'),find(fill,'srgbClr')[0]?.getAttribute('val')]:null}
  },await part.async('string'))
  assert.deepEqual(fields.map(([type])=>type),['slidenum','datetime1'])
  assert.ok(fields.every(([,id])=>/^\{[0-9a-f-]{36}\}$/i.test(id)))
  assert.equal(fields[1][2],date)
  assert.deepEqual(art,['19050','ED7D31','FFFFFF'])
 }
 await page.reload()
 await expect(thumbs).toHaveCount(2)
 const views=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>{
  const runs=slide.nodes.filter(n=>n.sourceId&&!n.decoration).map(n=>n.text.lines.flatMap(l=>l.runs))
  return {text:runs.map(parts=>parts.map(r=>r.text).join('')),outline:runs[2][0].outline}
 }))
 assert.deepEqual(views.map(v=>v.text),[['1',date,'Headline'],['2',date,'Headline']])
 for(const {outline} of views){
  assert.equal(outline.color.replace(/^#/,'').toUpperCase(),'ED7D31')
  assert.ok(Math.abs(outline.widthPx-style.width)<0.01)
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint ribbon inserts equations, charts, tables and drawn text boxes at desktop slide coordinates',{timeout:120000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.layout='LAYOUT_WIDE'
 deck.addSlide()
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer'}))
 const tab=page.getByRole('button',{name:'Insert',exact:true})
 const editor=page.locator('.slide-text-editor'),stage=page.locator('.stage-rel')
 await expect(stage).toBeVisible()
 await tab.click()
 await page.getByRole('button',{name:'Equation',exact:true}).click()
 const dialog=page.getByRole('dialog',{name:'Insert Equation'})
 await dialog.getByRole('textbox').fill('π')
 await dialog.getByRole('button',{name:'Insert',exact:true}).click()
 await expect(editor).toBeFocused()
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 const chartButton=page.getByRole('button',{name:'Chart',exact:true})
 if(!await chartButton.isVisible())await tab.click()
 await chartButton.click()
 await page.getByRole('button',{name:'Clustered Column',exact:true}).click()
 await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.some(n=>n.type==='chart'))).toBe(true)
 await expect(page.locator('.ribbon-tab-context.active')).toBeVisible()
 await tab.click()
 await page.locator('button[data-tip]').filter({has:page.getByText('Table',{exact:true})}).click()
 await page.locator('.rb-table-grid .rb-table-cell').nth(12).click()
 await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.some(n=>n.type==='table'))).toBe(true)
 await expect(page.locator('.ribbon-tab-context.active')).toBeVisible()
 await tab.click()
 await page.getByRole('button',{name:'Text Box',exact:true}).click()
 const area=await stage.boundingBox()
 await page.mouse.move(area.x+area.width*0.2,area.y+area.height*0.7)
 await page.mouse.down()
 await page.mouse.move(area.x+area.width*0.55,area.y+area.height*0.8,{steps:8})
 await page.mouse.up()
 await expect(editor).toBeFocused()
 await page.keyboard.type('Placement')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const frames=await page.evaluate(xml=>{
  const doc=new DOMParser().parseFromString(xml,'application/xml')
  return Array.from(doc.getElementsByTagNameNS('*','spTree')[0].children).filter(el=>['sp','graphicFrame'].includes(el.localName)).map(el=>{
   const transform=el.getElementsByTagNameNS('*','xfrm')[0]
   const offset=transform.getElementsByTagNameNS('*','off')[0],extent=transform.getElementsByTagNameNS('*','ext')[0]
   return {text:Array.from(el.getElementsByTagNameNS('*','t'),t=>t.textContent).join(''),box:[offset.getAttribute('x'),offset.getAttribute('y'),extent.getAttribute('cx'),extent.getAttribute('cy')].map(Number)}
  })
 },await zip.file('ppt/slides/slide1.xml').async('string'))
 assert.deepEqual(frames.map(f=>f.text),['π','','','Placement'])
 // Desktop uses a 1280 × 720 insertion viewport for this widescreen slide.
 const px=frames.map(f=>f.box.map(emu=>emu/9525))
 const close=(actual,expected,tolerance)=>assert.ok(Math.abs(actual-expected)<=tolerance,`expected ${expected} ± ${tolerance}, got ${actual}`)
 for(const [i,value] of [592,312,96,96].entries())close(px[0][i],value,1)
 for(const [i,value] of [214,76,853,569].entries())close(px[1][i],value,1)
 for(const [i,value] of [1280/6,720*0.105,1280*2/3,2*29.2*96/72].entries())close(px[2][i],value,1)
 for(const [i,value] of [256,504,448].entries())close(px[3][i],value,3)
 await page.reload()
 await expect(stage).toBeVisible()
 const reopened=await page.evaluate(async()=>{
  const slide=(await window.slidesApi.getRenderSlides())[0]
  return slide.nodes.filter(n=>!n.decoration&&n.sourceId).map(n=>[n.box.x,n.box.y,n.box.w].map(v=>v*1280/slide.widthPx))
 })
 assert.equal(reopened.length,4)
 for(const [i,box] of reopened.entries())for(const [j,v] of box.entries())close(v,px[i][j],1)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint previews Edit Points drags and saves the released freeform outline',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 deck.addSlide().addShape(deck.ShapeType.rect,{x:2,y:1.5,w:4,h:2,fill:{color:'008844'},line:{color:'008844'}})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const surface=page.locator('.stage-rel')
 await expect(surface).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const {box}=slide.nodes.find(n=>n.presetGeometry==='rect'&&!n.decoration)
 const {point,colorAt}=await shapeCanvas(page,slide,box)
 const start=point(0,0),end=point(.42,.48),center=point(.6,.6),sample=point(.12,.12)
 const pixel=()=>colorAt(sample)
 const green=[0,136,68],white=[255,255,255]
 const enter=async()=>{
  await page.mouse.click(center.x,center.y,{button:'right'})
  await page.getByText('Edit Points',{exact:true}).click()
 }
 const drag=async()=>{
  await page.mouse.move(start.x,start.y)
  await page.mouse.down()
  await page.mouse.move(end.x,end.y,{steps:12})
  await expect.poll(pixel).toEqual(white)
 }
 const edits=[]
 page.on('request',req=>{if(req.url().endsWith('/slides/apply'))edits.push(req.postDataJSON().ops)})
 await expect.poll(pixel).toEqual(green)
 await enter()
 await drag()
 assert.deepEqual(edits,[])
 assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),false)
 await page.keyboard.press('Escape')
 await page.mouse.up()
 await expect.poll(pixel).toEqual(green)
 const undo=page.getByRole('button',{name:'Undo',exact:true})
 await expect(undo).toBeDisabled()
 assert.deepEqual(edits,[])
 await drag()
 await page.mouse.up()
 await expect(undo).toBeEnabled()
 assert.deepEqual(edits.map(ops=>ops.map(op=>op.op)),[['setShapeCustomGeometry']])
 await undo.click()
 await expect.poll(pixel).toEqual(green)
 await expect(undo).toBeDisabled()
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(pixel).toEqual(white)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const xml=await saved.file('ppt/slides/slide1.xml').async('string')
 const origin=edits[0][0].path.cmds[0].pts
 assert.ok(origin.every(value=>value>0))
 assert.ok(xml.includes('<a:moveTo><a:pt x="'+origin[0]+'" y="'+origin[1]+'"/></a:moveTo>'))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(surface).toBeVisible()
 await expect.poll(pixel).toEqual(white)
})

test('PowerPoint previews a Bezier control drag on an imported freeform without moving the vertex',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addShape(deck.ShapeType.rect,{x:2,y:1.5,w:4,h:2,fill:{color:'008844'},line:{color:'008844'}})
 const zip=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
 const part='ppt/slides/slide1.xml',source=await zip.file(part).async('string')
 const custom='<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="10000" h="10000">'+
  '<a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:cubicBezTo><a:pt x="3300" y="0"/><a:pt x="6700" y="0"/><a:pt x="10000" y="0"/></a:cubicBezTo>'+
  '<a:lnTo><a:pt x="10000" y="10000"/></a:lnTo><a:lnTo><a:pt x="0" y="10000"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>'
 const xml=source.replace(/<a:prstGeom prst="rect">[\s\S]*?<\/a:prstGeom>/,custom)
 assert.notEqual(xml,source)
 zip.file(part,xml)
 const {page,f,id,file,original}=await openPresentation(t,await zip.generateAsync({type:'nodebuffer'}))
 const surface=page.locator('.stage-rel')
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect(surface).toBeVisible()
 const model=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const slide=await model(),shape=slide.nodes.find(n=>n.pathData&&!n.decoration)
 const {point,colorAt}=await shapeCanvas(page,slide,shape.box)
 const center=point(.6,.6),vertex=point(0,0),control=point(.33,0),end=point(.33,.65),sample=point(.3,.1)
 const pixel=()=>colorAt(sample)
 await expect.poll(pixel).toEqual([0,136,68])
 await page.mouse.click(center.x,center.y,{button:'right'})
 await page.getByText('Edit Points',{exact:true}).click()
 await expect.poll(()=>colorAt(vertex)).toEqual([0,0,0])
 await page.mouse.click(vertex.x,vertex.y)
 await expect.poll(()=>colorAt(control)).toEqual([255,255,255])
 await page.mouse.move(control.x,control.y)
 await page.mouse.down()
 await page.mouse.move(end.x,end.y,{steps:12})
 await expect.poll(pixel).toEqual([255,255,255])
 assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),false)
 await page.mouse.up()
 const path=async()=>(await model()).nodes.find(n=>n.sourceId===shape.sourceId).pathData
 await expect.poll(path).not.toBe(shape.pathData)
 const edited=await path()
 const next=edited.split(' '),before=shape.pathData.split(' ')
 assert.equal(before[3],'C')
 assert.ok(Number(next[5])>shape.box.h*.6)
 assert.deepEqual(next.slice(0,4),before.slice(0,4))
 assert.deepEqual(next.slice(6),before.slice(6))
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(path).toBe(shape.pathData)
 await expect.poll(pixel).toEqual([0,136,68])
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(path).toBe(edited)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready')
 await expect.poll(path).toBe(edited)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint ribbon indentation immediately resolves inherited list styles and keeps the shape selected',{timeout:90_000},async t=>{
 const source=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const part='ppt/slides/slide1.xml',xml=await source.file(part).async('string')
 const levels='<a:lstStyle><a:lvl1pPr marL="342900" indent="-228600"><a:buChar char="•"/><a:defRPr sz="2400"/></a:lvl1pPr>'+
  '<a:lvl2pPr marL="914400" indent="-228600"><a:buChar char="–"/><a:defRPr sz="1600"/></a:lvl2pPr></a:lstStyle>'
 source.file(part,xml.replace('<a:lstStyle/>',levels))
 const {page,f,id,file,original}=await openPresentation(t,await source.generateAsync({type:'nodebuffer'}))
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 const read=()=>page.evaluate(async()=>{
  const [slide]=await window.slidesApi.getRenderSlides(),shape=slide.nodes.find(n=>n.durableId==='e_904989a1')
  const runs=shape.text.lines[0].runs,body=runs.find(r=>!r.isBullet)
  return {marker:runs.find(r=>r.isBullet)?.text,size:body.fontSizePx,x:body.x}
 })
 const initial=await read()
 assert.equal(initial.marker,'•')
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const box=slide.nodes.find(n=>n.durableId==='e_904989a1').box
 const {point}=await shapeCanvas(page,slide,box),inside=point(.3,.4)
 await page.mouse.click(inside.x,inside.y)
 await page.getByRole('button',{name:'Paragraph',exact:true}).click()
 const increase=page.getByRole('button',{name:'Increase Indent',exact:true}),decrease=page.getByRole('button',{name:'Decrease Indent',exact:true})
 await increase.click()
 await expect.poll(async()=>(await read()).marker).toBe('–')
 const nested=await read()
 assert.ok(nested.size<initial.size)
 assert.ok(nested.x>initial.x)
 await decrease.click()
 await expect.poll(read).toEqual(initial)
 await increase.click()
 await expect.poll(read).toEqual(nested)
 await page.keyboard.press('Escape')
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const shape=(await saved.file(part).async('string')).match(/<p:sp>.*?<\/p:sp>/s)[0]
 assert.ok(shape.includes(levels))
 assert.match(shape,/<a:pPr[^>]* lvl="1"/)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 assert.deepEqual(await read(),nested)
 const nestedRevision=await revision()
 await page.mouse.dblclick(inside.x,inside.y)
 const editor=page.locator('.slide-text-editor')
 await expect(editor).toBeFocused()
 await page.keyboard.press('End')
 await page.keyboard.press('Shift+Tab')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await expect.poll(read).toEqual(initial)
 await page.keyboard.press('Control+s')
 await expect.poll(revision).not.toBe(nestedRevision)
 const promoted=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const paragraph=(await promoted.file(part).async('string')).match(/<a:p>.*?<\/a:p>/s)[0]
 assert.doesNotMatch(paragraph,/<a:pPr[^>]* (?:lvl|marL|indent)=/)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint canvas edit fits a right-aligned nowrap title and saves its anchored bounds',{timeout:90_000},async t=>{
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url)))
 const part='ppt/slides/slide1.xml',xml=await zip.file(part).async('string')
 zip.file(part,xml.replace('wrap="square"','wrap="none"').replace('<a:p><a:r>','<a:p><a:pPr algn="r"/><a:r>'))
 const {page,f,id,file,original}=await openPresentation(t,await zip.generateAsync({type:'nodebuffer'}))
 await expect(page.locator('.stage-rel')).toBeVisible()
 const readSlide=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const title=slide=>slide.nodes.find(node=>node.durableId==='e_904989a1')
 const slide=await readSlide(),before=title(slide).box
 const {point}=await shapeCanvas(page,slide,before),inside=point(.9,.2)
 const editor=page.locator('.slide-text-editor')
 await page.mouse.dblclick(inside.x,inside.y)
 await expect(editor).toBeFocused()
 await page.keyboard.press('Control+a')
 await page.keyboard.type('Net sales')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await expect.poll(async()=>title(await readSlide()).box.w).toBeLessThan(before.w/2)
 const after=title(await readSlide()).box
 assert.ok(Math.abs(before.x+before.w-after.x-after.w)<1)
 assert.ok(after.h<before.h)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const edited=await saved.file(part).async('string'),shape=edited.match(/<p:sp>.*?<\/p:sp>/s)[0]
 assert.match(shape,/<a:t>Net sales<\/a:t>/)
 const [x,w,h]=/<a:off x="(-?\d+)" y="\d+"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(shape).slice(1).map(Number)
 assert.equal(x+w,838200+5486400)
 assert.ok(h<914400)
 await page.reload()
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30_000})
 assert.deepEqual(title(await readSlide()).box,after)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint edits selected rich text through the browser context clipboard menu',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 deck.addSlide().addText('Menu text',{x:2,y:1.5,w:4,h:1,fontSize:32,align:'center',valign:'middle'})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const {box}=slide.nodes.find(n=>!n.decoration&&n.sourceId)
 const {point}=await shapeCanvas(page,slide,box),center=point(.5,.5)
 const editor=page.locator('.slide-text-editor')
 await page.mouse.dblclick(center.x,center.y)
 await expect(editor).toBeFocused()
 await page.keyboard.press('Control+a')
 const menu=async(label)=>{
  const pos=await editor.evaluate(el=>{
   const range=getSelection().getRangeAt(0),rect=range.getBoundingClientRect()
   if(!el.contains(range.commonAncestorContainer))throw Error('lost editor selection')
   return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}
  })
  await page.mouse.click(pos.x,pos.y,{button:'right'})
  await page.locator('.ctx-menu').getByRole('button',{name:new RegExp('^'+label+'\\b')}).click()
 }
 await menu('Copy')
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'Menu text')
 await menu('Cut')
 await expect(editor).toHaveText('')
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'Menu text')
 await page.keyboard.press('Control+z')
 await expect(editor).toHaveText('Menu text')
 await page.keyboard.press('Control+a')
 let imageRequests=0
 await page.route('**/unused-clipboard-image.png',route=>{imageRequests++;return route.abort()})
 const writeRichText=withImage=>page.evaluate(withImage=>{
  const html='<font color="#1268A3" face="Courier New" size="5"><strong>Budget</strong></font> <a href="https://example.com/approval"><i>approved</i></a>'
  return navigator.clipboard.write([new ClipboardItem({
   'text/html':new Blob([html+(withImage?'<img src="/unused-clipboard-image.png">':'')],{type:'text/html'}),
   'text/plain':new Blob(['Budget approved'],{type:'text/plain'}),
  })])
 },withImage)
 await writeRichText(false)
 const budgetFont=()=>editor.evaluate(el=>{
  const text=document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
  while(text.nextNode()){
   if(text.currentNode.textContent!=='Budget')continue
   const style=getComputedStyle(text.currentNode.parentElement)
   return {family:style.fontFamily,color:style.color,size:parseFloat(style.fontSize)}
  }
 })
 await page.keyboard.press('Control+v')
 await expect(editor).toHaveText('Budget approved')
 const keyboardFont=await budgetFont()
 assert.match(keyboardFont.family,/Courier New/)
 assert.equal(keyboardFont.color,'rgb(18, 104, 163)')
 await page.keyboard.press('Control+z')
 await expect(editor).toHaveText('Menu text')
 await page.keyboard.press('Control+a')
 await writeRichText(true)
 await menu('Paste')
 await expect(editor).toHaveText('Budget approved')
 assert.deepEqual(await budgetFont(),keyboardFont)
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const xml=await saved.file('ppt/slides/slide1.xml').async('string')
 const run=text=>[...xml.matchAll(/<a:r>.*?<\/a:r>/gs)].map(m=>m[0]).find(r=>r.includes('>'+text+'<'))
 assert.match(run('Budget'),/\bb="1"/)
 assert.match(run('Budget'),/\bsz="1800"/)
 assert.match(run('Budget'),/<a:latin[^>]*typeface="Courier New"/)
 assert.match(run('Budget'),/<a:srgbClr[^>]*val="1268A3"/)
 assert.match(run('approved'),/\bi="1"/)
 assert.match(run('approved'),/<a:hlinkClick\b/)
 assert.match(await saved.file('ppt/slides/_rels/slide1.xml.rels').async('string'),/https:\/\/example\.com\/approval/)
 assert.equal(imageRequests,0)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.mouse.dblclick(center.x,center.y)
 await expect(editor).toHaveText('Budget approved')
 const reopenedFont=await budgetFont()
 assert.match(reopenedFont.family,/Courier New/)
 assert.equal(reopenedFont.color,keyboardFont.color)
 assert.ok(Math.abs(reopenedFont.size-keyboardFont.size)<1,'font size survives rounding to half a point')
 // A clipboard permission prompt can finish after the user has moved the caret.
 await page.keyboard.press('Control+a')
 await page.evaluate(()=>{
  const clipboard=navigator.clipboard
  Object.defineProperty(clipboard,'read',{configurable:true,value:()=>new Promise(resolve=>{
   window.finishTextPaste=()=>resolve([new ClipboardItem({'text/plain':new Blob(['late paste'],{type:'text/plain'})})])
  })})
  window.pendingTextPaste=window.slidesApi.nativeClipboard('paste')
 })
 await page.keyboard.press('ArrowRight')
 await page.evaluate(async()=>{
  window.finishTextPaste()
  await window.pendingTextPaste
  delete navigator.clipboard.read
 })
 await expect(editor).toHaveText('Budget approved')
 await page.evaluate(()=>{
  Object.defineProperty(navigator.clipboard,'read',{configurable:true,value:async()=>[{
   types:['text/html','text/plain'],
   async getType(type){
    if(type==='text/html')throw new DOMException('HTML unavailable','NotFoundError')
    return new Blob([' <approved>'],{type:'text/plain'})
   },
  }]})
 })
 await menu('Paste')
 await expect(editor).toHaveText('Budget approved <approved>')
 await page.keyboard.press('Control+End')
 await page.evaluate(async()=>{
  await navigator.clipboard.writeText('!')
  Object.defineProperty(navigator.clipboard,'read',{configurable:true,value:async()=>[{
   types:['text/plain'],getType:async()=>{throw new DOMException('Format unavailable','NotFoundError')},
  }]})
 })
 await menu('Paste')
 await expect(editor).toHaveText('Budget approved <approved>!')
 await page.keyboard.press('Control+z')
 await expect(editor).toHaveText('Budget approved <approved>')
 await page.evaluate(()=>Object.defineProperty(navigator.clipboard,'read',{
  configurable:true,value:async()=>{throw new DOMException('Permission denied','NotAllowedError')},
 }))
 await menu('Paste')
 await expect(page.getByText('Browser clipboard unavailable. Press Ctrl+V.',{exact:true}).first()).toBeVisible()
 await expect(editor).toHaveText('Budget approved <approved>')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 const previous=await revision()
 await page.keyboard.press('Control+s')
 await expect.poll(revision).not.toBe(previous)
 const recovered=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const savedText=await page.evaluate(xml=>{
  const slide=new DOMParser().parseFromString(xml,'application/xml')
  return Array.from(slide.getElementsByTagNameNS('*','t'),node=>node.textContent).join('')
 },await recovered.file('ppt/slides/slide1.xml').async('string'))
 assert.equal(savedText,'Budget approved <approved>')
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 const reopened=await page.evaluate(async()=>{
  const [slide]=await window.slidesApi.getRenderSlides()
  return slide.nodes.flatMap(node=>node.text?.lines.map(line=>line.runs.map(run=>run.text).join(''))??[])
 })
 assert.equal(reopened.join(' ').replace(/\s+/g,' ').trim(),'Budget approved <approved>')
})

test('PowerPoint pastes HTML lists as editable numbered and bulleted paragraphs',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Agenda',{x:1,y:1,w:7,h:3,fontSize:20,valign:'top'})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const shape=slide.nodes.find(n=>n.sourceId&&!n.decoration)
 const {point}=await shapeCanvas(page,slide,shape.box),inside=point(.2,.1)
 const editor=page.locator('.slide-text-editor')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 let last=file.file.revision
 await page.mouse.dblclick(inside.x,inside.y)
 for(const route of ['menu','keyboard']){
  await expect(editor).toBeFocused()
  await page.keyboard.press('Control+a')
  await page.evaluate(route=>navigator.clipboard.write([new ClipboardItem({
   'text/html':new Blob(['<h2>Budget</h2><blockquote>Quarterly review</blockquote><ol start="3" type="A"><li><b>Plan</b><ul><li>Review</li></ul></li><li>Approve '+route+'</li></ol>'],{type:'text/html'}),
  })]),route)
  if(route==='menu')await page.getByRole('button',{name:'Paste',exact:true}).click()
  else await page.keyboard.press('Control+v')
  await expect(editor).toContainText('Approve '+route)
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  await page.keyboard.press('Control+s')
  await expect.poll(revision).not.toBe(last)
  last=await revision()
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,last))
  const xml=await zip.file('ppt/slides/slide1.xml').async('string')
  const heading=await page.evaluate(xml=>{
   const doc=new DOMParser().parseFromString(xml,'application/xml')
   const run=Array.from(doc.getElementsByTagNameNS('*','r')).find(node=>node.textContent==='Budget')
   const properties=run?.getElementsByTagNameNS('*','rPr')[0]
   return {bold:properties?.getAttribute('b'),size:Number(properties?.getAttribute('sz'))}
  },xml)
  assert.equal(heading.bold,'1')
  assert.ok(heading.size>2000,'heading remains larger than the 20 pt body text')
  const paragraphs=await page.evaluate(xml=>{
   const doc=new DOMParser().parseFromString(xml,'application/xml')
   const nodes=(el,tag)=>Array.from(el.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/main',tag))
   return nodes(doc,'p').map(p=>({
    text:nodes(p,'t').map(t=>t.textContent).join(''),level:Number(nodes(p,'pPr')[0]?.getAttribute('lvl')??0),
    number:nodes(p,'buAutoNum')[0]?.getAttribute('type')??null,start:nodes(p,'buAutoNum')[0]?.getAttribute('startAt')??null,
    bullet:nodes(p,'buChar').length>0,
   }))
  },xml)
  assert.deepEqual(paragraphs,[
   {text:'Budget',level:0,number:null,start:null,bullet:false},
   {text:'Quarterly review',level:0,number:null,start:null,bullet:false},
   {text:'Plan',level:0,number:'alphaUcPeriod',start:'3',bullet:false},
   {text:'Review',level:1,number:null,start:null,bullet:true},
   {text:'Approve '+route,level:0,number:'alphaUcPeriod',start:'3',bullet:false},
  ])
  await page.reload()
  await expect(page.locator('.stage-rel')).toBeVisible()
  await page.mouse.dblclick(inside.x,inside.y)
  await expect(editor.locator(':scope > div')).toHaveText(['Budget','Quarterly review','Plan','Review','Approve '+route])
  const markers=await editor.locator(':scope > div').evaluateAll(rows=>rows.map(row=>row.dataset.bulletText))
  assert.equal(markers[2],'C.')
  assert.ok(markers[3])
  assert.equal(markers[4],'D.')
  if(route==='keyboard'){
   await editor.getByText('Review',{exact:true}).click()
   await expect(editor).toBeFocused()
   await page.keyboard.press('End')
   await page.keyboard.type(' notes')
   await page.keyboard.press('Escape')
   await expect(editor).toHaveCount(0)
  }
 }
 await page.keyboard.press('Control+s')
 await expect.poll(revision).not.toBe(last)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.mouse.dblclick(inside.x,inside.y)
 await expect(editor.locator(':scope > div')).toHaveText(['Budget','Quarterly review','Plan','Review notes','Approve keyboard'])
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint keeps spreadsheet rows and empty cells when pasted into slide text',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Forecast',{x:1,y:1,w:7,h:3,fontSize:20,valign:'top'})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 const [slide]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
 const shape=slide.nodes.find(n=>n.sourceId&&!n.decoration)
 const {point}=await shapeCanvas(page,slide,shape.box),inside=point(.1,.1)
 const editor=page.locator('.slide-text-editor')
 let revision=file.file.revision
 for(const route of ['menu','keyboard']){
  await page.mouse.dblclick(inside.x,inside.y)
  await expect(editor).toBeFocused()
  await page.keyboard.press('Control+a')
  await page.evaluate(route=>navigator.clipboard.write([new ClipboardItem({
   'text/html':new Blob(['<table><tr><th rowspan="2">Region</th><th colspan="2">Quarters</th><th>Total</th></tr><tr><th>Q1</th><th>Q2</th><th>Year</th></tr><tr><td>'+route+'</td><td></td><td><i>42</i></td></tr></table>'],{type:'text/html'}),
  })]),route)
  if(route==='menu')await page.getByRole('button',{name:'Paste',exact:true}).click()
  else await page.keyboard.press('Control+v')
  await expect(editor).toContainText('42')
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  await page.keyboard.press('Control+s')
  const head=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
  await expect.poll(head).not.toBe(revision)
  revision=await head()
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,revision))
  const saved=await page.evaluate(xml=>{
   const doc=new DOMParser().parseFromString(xml,'application/xml')
   const rows=Array.from(doc.getElementsByTagNameNS('*','p'))
   const amount=Array.from(doc.getElementsByTagNameNS('*','r')).find(run=>run.textContent==='42')
   return {rows:rows.map(row=>Array.from(row.getElementsByTagNameNS('*','t'),t=>t.textContent).join('')),
    italic:amount?.getElementsByTagNameNS('*','rPr')[0]?.getAttribute('i')}
  },await zip.file('ppt/slides/slide1.xml').async('string'))
  assert.deepEqual(saved,{rows:['Region\tQuarters\t\tTotal','\tQ1\tQ2\tYear',route+'\t\t42'],italic:'1'})
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:30000})
 }
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint saves ribbon bullet fonts on the edited paragraphs',{timeout:90000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Plan\nReview\nDone',{x:1,y:1,w:7,h:3,fontSize:20,valign:'top'})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const shape=slide.nodes.find(n=>n.sourceId&&!n.decoration)
 const {point}=await shapeCanvas(page,slide,shape.box),inside=point(.2,.1)
 const editor=page.locator('.slide-text-editor'),panel=page.locator('.rb-para-drop')
 await page.mouse.dblclick(inside.x,inside.y)
 for(const [text,glyph] of [['Plan','○'],['Review','✓']]){
  await editor.getByText(text,{exact:true}).click()
  if(!await panel.isVisible())await page.getByRole('button',{name:'Paragraph',exact:true}).click()
  await panel.locator('.rb-bullet-tile').filter({has:page.getByText(glyph,{exact:true})}).click()
  await expect(editor.getByText(text,{exact:true}).locator('xpath=ancestor::div[@data-bullet][1]')).toHaveAttribute('data-bullet','char')
 }
 await editor.getByText('Done',{exact:true}).click()
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 const xml=await saved.file('ppt/slides/slide1.xml').async('string')
 const paragraphs=await page.evaluate(xml=>{
  const doc=new DOMParser().parseFromString(xml,'application/xml')
  const parts=(el,tag)=>Array.from(el.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/main',tag))
  return parts(doc,'p').map(p=>[parts(p,'t').map(t=>t.textContent).join(''),parts(p,'buChar')[0]?.getAttribute('char')??null,parts(p,'buFont')[0]?.getAttribute('typeface')??null])
 },xml)
 assert.deepEqual(paragraphs,[['Plan','o','Courier New'],['Review','ü','Wingdings'],['Done',null,null]])
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.mouse.dblclick(inside.x,inside.y)
 const rows=editor.locator(':scope > div')
 await expect(rows).toHaveText(['Plan','Review','Done'])
 const glyphs=await page.evaluate(async sourceId=>{
  const slide=(await window.slidesApi.getRenderSlides())[0]
  const shape=slide.nodes.find(node=>node.sourceId===sourceId)
  return shape.text.lines.flatMap(line=>line.runs).filter(run=>run.isBullet).map(run=>[run.text,run.fontFamily])
 },shape.sourceId)
 assert.deepEqual(glyphs,[['o','Courier New'],['\uF0FC','Wingdings']])
 const markers=await rows.evaluateAll(rows=>rows.map(row=>row.dataset.bulletText??null))
 assert.deepEqual(markers,['o','\uF0FC',null])
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint saves a local picture bullet on the selected paragraph',{timeout:90000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Plan\nReview\nDone',{x:1,y:1,w:7,h:3,fontSize:20,valign:'top'})
 const png=new PNG({width:640,height:160})
 png.data.set(randomBytes(png.data.length))
 const bytes=PNG.sync.write(png)
 assert.ok(bytes.length>256*1024)
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const shape=slide.nodes.find(n=>n.sourceId&&!n.decoration)
 const {point}=await shapeCanvas(page,slide,shape.box),inside=point(.2,.1)
 const editor=page.locator('.slide-text-editor'),rows=editor.locator(':scope > div')
 await page.mouse.dblclick(inside.x,inside.y)
 await editor.getByText('Review',{exact:true}).click()
 const panel=page.locator('.rb-para-drop')
 const pickPicture=async buffer=>{
  if(!await panel.isVisible())await page.getByRole('button',{name:'Paragraph',exact:true}).click()
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),panel.getByRole('button',{name:'Picture…',exact:true}).click()])
  await picker.setFiles({name:'marker.png',mimeType:'image/png',buffer})
 }
 await pickPicture(bytes)
 await expect(rows.nth(1)).toHaveAttribute('data-bullet-img','1')
 const markerSize=()=>rows.nth(1).evaluate(row=>{
  const image=getComputedStyle(row,'::after'),spacer=getComputedStyle(row,'::before')
  return {width:parseFloat(image.width),height:parseFloat(image.height),advance:parseFloat(spacer.width)}
 })
 const preview=await markerSize()
 assert.ok(Math.abs(preview.width/preview.height-4)<0.01,'live picture bullet keeps the 4:1 aspect ratio')
 assert.ok(preview.advance>=preview.width-0.01,'the first line leaves room for the full picture')
 await pickPicture(PNG.sync.write(new PNG({width:8,height:32})))
 await expect.poll(async()=>(await markerSize()).width).toBeLessThan(preview.height)
 const narrow=await markerSize()
 assert.ok(Math.abs(narrow.width/narrow.height-0.25)<0.01)
 assert.ok(narrow.advance>narrow.width&&narrow.advance<preview.advance,'a narrow replacement uses the hanging indent again')
 await pickPicture(bytes)
 await expect.poll(markerSize).toEqual(preview)
 await editor.getByText('Done',{exact:true}).click()
 const apply=page.waitForResponse(r=>r.url().endsWith('/slides/apply'))
 await page.keyboard.press('Escape')
 assert.equal((await apply).status(),200)
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const firstRevision=await revision()
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,firstRevision))
 const xml=await saved.file('ppt/slides/slide1.xml').async('string')
 const paragraphs=xml.match(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g)
 assert.equal(paragraphs.length,3)
 const [before,selected,after]=paragraphs
 assert.doesNotMatch(before+after,/<a:buBlip\b/)
 const marker=selected.match(/<a:buBlip>\s*<a:blip r:embed="([^"]+)"/)
 assert.ok(marker)
 const rels=await saved.file('ppt/slides/_rels/slide1.xml.rels').async('string')
 const path=await page.evaluate(({rels,id})=>new DOMParser().parseFromString(rels,'application/xml').querySelector('[Id="'+id+'"]').getAttribute('Target'),{rels,id:marker[1]})
 assert.deepEqual(await saved.file(join('ppt/slides',path)).async('nodebuffer'),bytes)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.mouse.dblclick(inside.x,inside.y)
 await expect(rows).toHaveText(['Plan','Review','Done'])
 assert.deepEqual(await rows.evaluateAll(rows=>rows.map(r=>r.dataset.bulletImg??null)),[null,'1',null])
 const image=await rows.nth(1).evaluate(row=>row.style.getPropertyValue('--bullet-img'))
 assert.ok(image.includes(bytes.toString('base64')))
 const reopened=await markerSize()
 const canvas=await page.evaluate(async sourceId=>{
  const slide=(await window.slidesApi.getRenderSlides())[0]
  const line=slide.nodes.find(n=>n.sourceId===sourceId).text.lines.find(l=>l.runs.some(r=>r.isBullet&&r.image))
  const marker=line.runs.find(r=>r.isBullet),body=line.runs.find(r=>!r.isBullet)
  return {width:marker.widthPx,height:marker.ascentPx,advance:body.x-marker.x}
 },shape.sourceId)
 for(const metric of ['width','height','advance']){
  assert.ok(Math.abs(preview[metric]-canvas[metric])<0.1,`live ${metric} agrees with the canvas`)
  assert.ok(Math.abs(reopened[metric]-canvas[metric])<0.1,`reopened ${metric} agrees with the canvas`)
 }
 await editor.getByText('Review',{exact:true}).click()
 await page.keyboard.press('End')
 await page.keyboard.type(' notes')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 await expect.poll(revision).not.toBe(firstRevision)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.mouse.dblclick(inside.x,inside.y)
 await expect(rows).toHaveText(['Plan','Review notes','Done'])
 assert.ok((await rows.nth(1).evaluate(row=>row.style.getPropertyValue('--bullet-img'))).includes(bytes.toString('base64')))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint Home clipboard keeps edits inside the active text box',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addText('Quarterly plan',{x:2,y:1.5,w:4,h:1,fontSize:32,align:'center',valign:'middle'})
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const shape=slide.nodes.find(n=>!n.decoration&&n.sourceId)
 const {point}=await shapeCanvas(page,slide,shape.box),center=point(.5,.5)
 const copy=page.getByRole('button',{name:/^Copy \(/}),cut=page.getByRole('button',{name:/^Cut \(/})
 const paste=page.getByRole('button',{name:'Paste',exact:true}),editor=page.locator('.slide-text-editor')
 await page.mouse.dblclick(center.x,center.y)
 await expect(editor).toBeFocused()
 await page.keyboard.press('Control+End')
 for(let i=0;i<4;i++)await page.keyboard.press('Shift+ArrowLeft')
 assert.equal(await page.evaluate(()=>getSelection().toString()),'plan')
 await copy.click()
 await expect(editor).toBeFocused()
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'plan')
 await cut.click()
 await expect(editor).toHaveText('Quarterly')
 await expect(cut).toBeDisabled()
 await expect(copy).toBeDisabled()
 await page.evaluate(()=>navigator.clipboard.writeText('forecast'))
 await paste.click()
 await expect(editor).toHaveText('Quarterly forecast')
 await page.keyboard.press('Control+z')
 await expect(editor).toHaveText('Quarterly')
 await paste.click()
 await expect(editor).toHaveText('Quarterly forecast')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 const saved=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 assert.deepEqual(saved.nodes.filter(n=>!n.decoration&&n.sourceId).map(n=>n.sourceId),[shape.sourceId])
 await page.mouse.dblclick(center.x,center.y)
 await expect(editor).toHaveText('Quarterly forecast')
})

test('PowerPoint Home clipboard copies and cuts the selected thumbnails in deck order',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 for(const label of ['A','B','C','D'])deck.addSlide().addText(label,{x:1,y:1,w:2,h:1})
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 const thumbs=page.locator('.thumb'),copies=page.getByRole('button',{name:/^Copy \(/})
 const cut=page.getByRole('button',{name:/^Cut \(/}),paste=page.getByRole('button',{name:'Paste',exact:true})
 const titles=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
  slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text))??[]).join('')))
 await expect(thumbs).toHaveCount(4)
 await thumbs.nth(1).click()
 await thumbs.nth(3).click({modifiers:['Control']})
 await expect(copies).toBeEnabled()
 await copies.click()
 await expect.poll(()=>page.evaluate(()=>window.slidesApi.hasSlideClipboard())).toBe(true)
 await paste.click()
 await expect(thumbs).toHaveCount(6)
 await expect.poll(titles).toEqual(['A','B','C','D','B','D'])
 await cut.click()
 await expect(thumbs).toHaveCount(4)
 await thumbs.first().click()
 await paste.click()
 const moved=['A','B','D','B','C','D']
 await expect.poll(titles).toEqual(moved)
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(titles).toEqual(['A','B','C','D'])
 await page.getByRole('button',{name:'Redo',exact:true}).click()
 await expect.poll(titles).toEqual(moved)
 await thumbs.first().click()
 await thumbs.last().click({modifiers:['Shift']})
 await expect(cut).toBeDisabled()
 await expect(copies).toBeEnabled()
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 await page.reload()
 await expect(thumbs).toHaveCount(6)
 await expect.poll(titles).toEqual(moved)
})

test('PowerPoint Home clipboard distinguishes a table cell from the selected table',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addTable([['North','South']],{x:2,y:1.5,w:5,h:1,fontSize:24})
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 await expect(page.locator('.stage-rel')).toBeVisible()
 const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const table=slide.nodes.find(n=>n.type==='table'),cell=table.cells[0]
 const {point}=await shapeCanvas(page,slide,table.box)
 const middle=point((cell.x+cell.w/2)/table.box.w,(cell.y+cell.h/2)/table.box.h)
 const editor=page.locator('.slide-text-editor'),copy=page.getByRole('button',{name:/^Copy \(/})
 const paste=page.getByRole('button',{name:'Paste',exact:true})
 await page.mouse.dblclick(middle.x,middle.y)
 await expect(editor).toBeFocused()
 await page.keyboard.press('Control+a')
 await page.getByRole('button',{name:'Home',exact:true}).click()
 await expect(editor).toBeFocused()
 await copy.click()
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'North')
 await page.evaluate(()=>navigator.clipboard.writeText('West'))
 await paste.click()
 await expect(editor).toHaveText('West')
 await page.keyboard.press('Escape')
 await expect(editor).toHaveCount(0)
 const tables=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.filter(n=>n.type==='table')
  .map(n=>n.cells.map(c=>c.text?.lines.flatMap(l=>l.runs.map(r=>r.text)).join(''))))
 await expect.poll(tables).toEqual([['West','South']])
 await copy.click()
 await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.clipboardExternal()).kind)).toBe('internal')
 await paste.click()
 await expect.poll(tables).toEqual([['West','South'],['West','South']])
 await page.getByRole('button',{name:'Undo',exact:true}).click()
 await expect.poll(tables).toEqual([['West','South']])
 await page.keyboard.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 await expect.poll(tables).toEqual([['West','South']])
})

async function editOutputText(page,cell,marker){
 const editor=page.locator('.slide-text-editor')
 const current=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
 const node=current.nodes.find(n=>cell?n.type==='table':!n.decoration&&n.type!=='table'&&n.text?.lines.length)
 const {point}=await shapeCanvas(page,current,node.box)
 const center=cell?point((node.cells[0].x+node.cells[0].w/2)/node.box.w,(node.cells[0].y+node.cells[0].h/2)/node.box.h):point(.5,.5)
 await page.mouse.dblclick(center.x,center.y)
 await expect(editor).toBeFocused()
 await editor.press('Control+a')
 await page.keyboard.insertText(marker)
}

test('PowerPoint image and PDF exports use canvas edits pending when the file menu opens',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS(),slide=deck.addSlide()
 slide.addText('Original heading',{x:1,y:1,w:6,h:1,fontSize:32,align:'center',valign:'middle'})
 slide.addTable([['Original cell','East']],{x:1,y:3,w:6,h:1,fontSize:24})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 await expect(page.locator('.stage-rel')).toBeVisible()
 const fileTab=page.locator('.ribbon-tab-file'),editor=page.locator('.slide-text-editor')
 const pngPixels=async file=>{
  const archive=await JSZip.loadAsync(await readFile(await file.path()))
  const [entry]=archive.file(/\.png$/)
  return createHash('sha256').update(PNG.sync.read(await entry.async('nodebuffer')).data).digest('hex')
 }
 const pngButton=page.getByRole('button',{name:/^Export as PNG/})
 const downloadPng=async()=>{
  await fileTab.click()
  const [file]=await Promise.all([page.waitForEvent('download'),pngButton.click()])
  return pngPixels(file)
 }
 const before=await downloadPng()
 for(const cell of [false,true]){
  await editOutputText(page,cell,cell?'Current cell':'Current heading')
  if(cell){
   let rejectWrite,started=false
   const rejection=new Promise(resolve=>{rejectWrite=resolve})
   await page.route('**/slides/apply',async route=>{
    started=true
    await rejection
    await route.fulfill({status:503,body:''})
   },{times:1})
   try{
    await fileTab.click()
    await expect.poll(()=>started).toBe(true)
    await page.getByRole('button',{name:'Export as Video (MP4)…',exact:true}).click()
    await expect(page.locator('.export-video-dialog')).toHaveCount(0)
   }finally{rejectWrite()}
   await expect(page.locator('.status-msg')).toContainText('Video export failed')
   await expect(editor).toHaveText('Current cell')
   await editor.focus()
  }
  let release,writes=0
  const pending=new Promise(resolve=>{release=resolve})
  const hold=async route=>{writes++;await pending;await route.continue()}
  await page.route('**/slides/apply',hold)
  const download=page.waitForEvent('download')
  try{
   await fileTab.click()
   await expect.poll(()=>writes).toBe(1)
   const action=cell?page.getByRole('button',{name:'Export as PDF…',exact:true}):pngButton
   await action.click()
  }finally{release()}
  const output=await download
  await page.unroute('**/slides/apply',hold)
  await expect(editor).toHaveCount(0)
  assert.equal(writes,1)
  if(cell){
   const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
   const pdf=getDocument({data:Uint8Array.from(await readFile(await output.path()))})
   try{
    const doc=await pdf.promise,first=await doc.getPage(1)
    const text=(await first.getTextContent()).items.map(item=>item.str).join(' ').replace(/\s+/g,' ')
    assert.match(text,/Current heading/)
    assert.match(text,/Current cell/)
    assert.doesNotMatch(text,/Original cell/)
   }finally{await pdf.destroy()}
  }else{
   const exported=await pngPixels(output)
   assert.notEqual(exported,before)
   assert.equal(exported,await downloadPng())
  }
 }
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('PowerPoint prints the committed canvas text or table cell while preserving the saved revision',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS(),slide=deck.addSlide()
 slide.addText('Old title',{x:1,y:1,w:6,h:1,fontSize:32,align:'center',valign:'middle'})
 slide.addTable([['Old cell','East']],{x:1,y:3,w:6,h:1,fontSize:24})
 const {page,f,id,file,original}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const dialog=page.getByRole('dialog',{name:'Print',exact:true}),editor=page.locator('.slide-text-editor')
 await expect(page.locator('.stage-rel')).toBeVisible()
 await page.evaluate(()=>{
  const append=document.body.append
  document.body.append=function(...children){
   for(const frame of children){
    if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
    frame.addEventListener('load',()=>{
     frame.contentWindow.print=()=>{window.printedCanvasImage=frame.contentDocument.querySelector('img').src}
    },{capture:true,once:true})
   }
   return append.apply(this,children)
  }
 })
 const pixelHash=data=>createHash('sha256').update(PNG.sync.read(Buffer.from(data.split(',')[1],'base64')).data).digest('hex')
 const preview=async()=>{
  const img=dialog.frameLocator('iframe').locator('.page img')
  await expect(img).toBeVisible()
  const data=await img.evaluate(async el=>{
   await el.decode()
   const canvas=document.createElement('canvas')
   canvas.width=el.naturalWidth
   canvas.height=el.naturalHeight
   canvas.getContext('2d').drawImage(el,0,0)
   return canvas.toDataURL()
  })
  return pixelHash(data)
 }
 await page.keyboard.press('Control+p')
 let before=await preview()
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 for(const cell of [false,true]){
  const marker=cell?'New table value':'New presentation heading'
  await editOutputText(page,cell,marker)
  if(!cell){
   await page.route('**/slides/apply',route=>route.fulfill({status:503,body:''}),{times:1})
   await editor.press('Control+p')
   await expect(page.locator('.status-msg')).toContainText('Print failed')
   await expect(dialog).toHaveCount(0)
   await expect(editor).toHaveText(marker)
  }
  let release,writes=0
  const pending=new Promise(resolve=>{release=resolve})
  const hold=async route=>{writes++;await pending;await route.continue()}
  await page.route('**/slides/apply',hold)
  try{
   await editor.press('Control+p')
   await expect.poll(()=>writes).toBe(1)
   // Other print entry points must use the same pending edit.
   if(cell){
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name:/^Print…/}).click()
   }else{
    await page.evaluate(()=>window.dispatchEvent(new Event('dyoffice-print-document',{cancelable:true})))
   }
   await expect(dialog).toHaveCount(0)
  }finally{release()}
  const edited=await preview()
  await page.unroute('**/slides/apply',hold)
  assert.notEqual(edited,before)
  assert.equal(writes,1)
  const text=await page.evaluate(async cell=>{
   const [slide]=await window.slidesApi.getRenderSlides()
   return (cell?slide.nodes.find(n=>n.type==='table').cells:slide.nodes).flatMap(n=>n.text?.lines.flatMap(l=>l.runs.map(r=>r.text))??[]).join('')
  },cell)
  assert.ok(text.includes(marker))
  await dialog.getByRole('button',{name:'Print',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  assert.equal(pixelHash(await page.evaluate(()=>window.printedCanvasImage)),edited)
  await page.keyboard.press('Control+p')
  assert.equal(await preview(),edited)
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  before=edited
 }
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
})

test('editing formatted speaker notes retains run styles and soft breaks after save and reopen',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Status marker')
 const archive=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer',compression:true}))
 const part='ppt/notesSlides/notesSlide1.xml',source=await archive.file(part).async('string')
 const label='<a:t>Status: </a:t></a:r>',value='<a:r><a:rPr b="1"/><a:t>draft</a:t></a:r>'
 const next='<a:br><a:rPr lang="fr-FR"/></a:br><a:r><a:rPr i="1"/><a:t>Follow up</a:t>'
 const rich=source.replace('<a:t>Status marker</a:t>',label+value+next)
 assert.notEqual(rich,source)
 archive.file(part,rich)
 const {page,f,id,file,original}=await openPresentation(t,await archive.generateAsync({type:'nodebuffer'}))
 const notes=page.locator('.notes-pane textarea')
 await expect(notes).toHaveValue('Status: draft\nFollow up',{timeout:30_000})
 const edited='Status: ready & reviewed\nFollow up'
 await notes.fill(edited)
 await notes.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 assert.equal(await saved.file(part).async('string'),rich.replace('>draft<','>ready &amp; reviewed<'))
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(notes).toHaveValue(edited)
})

async function editSpeakerNoteLink(t,typing){
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Note marker')
 const archive=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer',compression:true}))
 const part='ppt/notesSlides/notesSlide1.xml',rels='ppt/notesSlides/_rels/notesSlide1.xml.rels'
 const source=await archive.file(part).async('string')
 const label='<a:t>Visit </a:t></a:r>',link='<a:r><a:rPr b="1"><a:hlinkClick r:id="rIdNotesWeb"/></a:rPr><a:t>website</a:t>'
 const rich=source.replace('<a:t>Note marker</a:t>',label+link)
 assert.notEqual(rich,source)
 const targets=(await archive.file(rels).async('string')).replace('</Relationships>',
  '<Relationship Id="rIdNotesWeb" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.org/" TargetMode="External"/></Relationships>')
 archive.file(part,rich)
 archive.file(rels,targets)
 const {page,f,id,file,original}=await openPresentation(t,await archive.generateAsync({type:'nodebuffer'}))
 const notes=page.locator('.notes-pane textarea'),revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 const savedNotes=async rev=>{
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,rev))
  assert.equal(await zip.file(rels).async('string'),targets)
  return zip.file(part).async('string')
 }
 await expect(notes).toHaveValue('Visit website',{timeout:30_000})
 await notes.focus()
 await notes.evaluate(el=>el.setSelectionRange(7,7))
 await notes.press('Enter')
 if(typing)await page.keyboard.insertText('new & ')
 const splitText=typing?'Visit w\nnew & ebsite':'Visit w\nebsite'
 await expect(notes).toHaveValue(splitText)
 await notes.press('Control+s')
 await expect.poll(revision).not.toBe(file.file.revision)
 const splitRevision=await revision()
 const first=link.replace('>website<','>w<')+'</a:r>'
 const second=link.replace('>website<',typing?'>new &amp; ebsite<':'>ebsite<')
 const split=rich.replace(link,first+'</a:p><a:p>'+second)
 assert.equal(await savedNotes(splitRevision),split)
 await page.reload()
 await expect(notes).toHaveValue(splitText,{timeout:30_000})
 await notes.focus()
 await notes.evaluate(el=>el.setSelectionRange(8,8))
 await notes.press('Backspace')
 if(typing)await page.keyboard.insertText('my ')
 const joinedText=typing?'Visit wmy new & ebsite':'Visit website'
 await expect(notes).toHaveValue(joinedText)
 await notes.press('Control+s')
 await expect.poll(revision).not.toBe(splitRevision)
 const joinedSecond=link.replace('>website<',typing?'>my new &amp; ebsite<':'>ebsite<')
 assert.equal(await savedNotes(await revision()),rich.replace(link,first+joinedSecond))
 assert.equal(await savedNotes(splitRevision),split)
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(notes).toHaveValue(joinedText,{timeout:30_000})
}

test('Enter and Backspace retain a speaker-note hyperlink through split and joined PPTX revisions',{timeout:90_000},t=>editSpeakerNoteLink(t,false))

test('typing after splitting and joining a speaker-note hyperlink survives a single save per edit',{timeout:90_000},t=>editSpeakerNoteLink(t,true))

test('undoing a speaker-note cut preserves the original notes part and leaves the presentation clean',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Quarterly plan')
 deck.addSlide().addNotes('Second slide')
 const archive=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer',compression:true}))
 const part='ppt/notesSlides/notesSlide1.xml',source=await archive.file(part).async('string')
 const rich=source.replace('<a:t>Quarterly plan</a:t>','<a:t>Quarterly </a:t></a:r><a:r><a:rPr b="1"/><a:t>plan</a:t>')
 assert.notEqual(rich,source)
 archive.file(part,rich)
 const {page,f,file,id,original}=await openPresentation(t,await archive.generateAsync({type:'nodebuffer'}))
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin})
 const notes=page.locator('.notes-pane textarea'),save=page.locator('button.qa-btn[aria-label^="Save"]')
 const thumbs=page.locator('.thumb'),edits=[]
 page.on('request',req=>{if(req.url().endsWith('/slides/apply'))edits.push(...req.postDataJSON().ops.filter(op=>op.op==='setNotes'))})
 await expect(notes).toHaveValue('Quarterly plan')
 await notes.focus()
 await notes.press('Control+End')
 await notes.press('Control+Shift+ArrowLeft')
 await page.getByRole('button',{name:/^Cut \(/}).click()
 await expect(notes).toHaveValue('Quarterly ')
 assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'plan')
 await expect(save).toBeEnabled()
 await notes.press('Control+z')
 await expect(notes).toHaveValue('Quarterly plan')
 await expect(save).toBeDisabled()
 await thumbs.nth(1).click()
 await expect(notes).toHaveValue('Second slide')
 assert.deepEqual(edits,[])
 await expect(page.getByRole('button',{name:'Undo',exact:true})).toBeDisabled()
 assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
 await notes.focus()
 await notes.press('Control+End')
 await page.evaluate(()=>navigator.clipboard.writeText(' revised'))
 await page.getByRole('button',{name:'Paste',exact:true}).click()
 await expect(notes).toHaveValue('Second slide revised')
 await notes.press('Control+s')
 const revision=async()=>(await f.files.openFile(f.alice.token,id)).file.revision
 await expect.poll(revision).not.toBe(file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,await revision()))
 assert.equal(await saved.file(part).async('string'),rich)
 assert.deepEqual(edits.map(op=>op.text),['Second slide revised'])
 assert.deepEqual(await f.files.readFile(f.alice.token,id,file.file.revision),original)
 await page.reload()
 await expect(notes).toHaveValue('Quarterly plan')
 await thumbs.nth(1).click()
 await expect(notes).toHaveValue('Second slide revised')
})

test('reverting speaker notes during a pending write saves the final text',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Original notes')
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const field=page.locator('.notes-pane textarea'),edits=[]
 await expect(field).toHaveValue('Original notes')
 let release
 const stalled=new Promise(resolve=>{release=resolve})
 await page.route('**/slides/apply',async route=>{
  const note=route.request().postDataJSON().ops.find(op=>op.op==='setNotes')
  if(note){
   edits.push(note.text)
   if(edits.length===1)await stalled
  }
  await route.continue()
 })
 try{
  await field.fill('Pending replacement')
  await field.press('Control+s')
  await expect.poll(()=>edits).toEqual(['Pending replacement'])
  await field.fill('Original notes')
 }finally{release()}
 await expect.poll(()=>edits).toEqual(['Pending replacement','Original notes'])
 await expect(page.locator('.status-msg')).toContainText('Saved')
 const revision=(await f.files.openFile(f.alice.token,id)).file.revision
 assert.notEqual(revision,file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,revision))
 const xml=await saved.file('ppt/notesSlides/notesSlide1.xml').async('string')
 assert.match(xml,/>Original notes</)
 assert.doesNotMatch(xml,/Pending replacement/)
 await page.reload()
 await expect(field).toHaveValue('Original notes')
})

async function withDelayedOpeningNotes(page,whilePending){
 const pattern='**/slides/notes'
 let release,reading,first=true
 const stalled=new Promise(resolve=>{release=resolve}),started=new Promise(resolve=>{reading=resolve})
 const delay=async route=>{
  if(!first)return route.continue()
  first=false
  const response=await route.fetch()
  reading()
  await stalled
  await route.fulfill({response,headers:{...response.headers(),'x-test-delayed-notes':'1'}})
 }
 await page.route(pattern,delay)
 const delivered=page.waitForResponse(response=>response.headers()['x-test-delayed-notes']==='1')
 try{
  await page.reload()
  await started
  await whilePending()
 }finally{
  release()
  await (await delivered).finished()
  await page.unroute(pattern,delay)
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
 }
}

test('speaker notes distinguish an unknown baseline from an intentionally empty draft',{timeout:120_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Stored original')
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const field=page.locator('.notes-pane textarea'),save=page.locator('button.qa-btn[aria-label^="Save"]')
 await expect(field).toHaveValue('Stored original')
 for(const replacement of ['Stored original','']){
  await withDelayedOpeningNotes(page,async()=>{
   await field.fill('Temporary draft')
   await field.fill(replacement)
   await expect(save).toBeEnabled()
  })
  await expect(field).toHaveValue(replacement)
  if(replacement){
   await expect(save).toBeDisabled()
   assert.equal((await f.files.openFile(f.alice.token,id)).file.revision,file.file.revision)
  }else{
   await expect(save).toBeEnabled()
   await field.press('Control+s')
   await expect(page.locator('.status-msg')).toContainText('Saved')
   await expect(save).toBeDisabled()
  }
 }
 const revision=(await f.files.openFile(f.alice.token,id)).file.revision
 assert.notEqual(revision,file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,revision))
 assert.doesNotMatch(await saved.file('ppt/notesSlides/notesSlide1.xml').async('string'),/Stored original|Temporary draft/)
 await page.reload()
 await expect(page.locator('.stage-rel')).toBeVisible()
 assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(0)),'')
})

test('a delayed host response cannot discard notes edited after a newer save',{timeout:90_000},async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs'),deck=new PptxGenJS()
 deck.addSlide().addNotes('Opening slide')
 deck.addSlide().addNotes('First version')
 const {page,f,id,file}=await openPresentation(t,await deck.write({outputType:'nodebuffer',compression:true}))
 const field=page.locator('.notes-pane textarea'),save=page.locator('button.qa-btn[aria-label^="Save"]')
 await expect(field).toHaveValue('Opening slide')
 // Delay delivery to the shared renderer after the native Web read has released its request slot.
 await page.evaluate(()=>{
  const api=window.slidesApi,read=api.getNotes
  api.getNotes=async index=>{
   const text=await read(index)
   if(index===1){
    api.getNotes=read
    await new Promise(resolve=>{window.deliverNote=resolve})
   }
   return text
  }
 })
 await page.locator('.thumb').nth(1).click()
 await page.waitForFunction(()=>typeof window.deliverNote==='function')
 try{
  await field.fill('Published replacement')
  await field.press('Control+s')
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await expect(save).toBeDisabled()
  await field.fill('First version')
 }finally{
  await page.evaluate(()=>{window.deliverNote();return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))})
 }
 await expect(field).toHaveValue('First version')
 await expect(save).toBeEnabled()
 await field.press('Control+s')
 await expect(save).toBeDisabled()
 const revision=(await f.files.openFile(f.alice.token,id)).file.revision
 assert.notEqual(revision,file.file.revision)
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,id,revision))
 assert.match(await saved.file('ppt/notesSlides/notesSlide2.xml').async('string'),/>First version</)
})
