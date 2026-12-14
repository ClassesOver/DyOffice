import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:https'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {chromium,expect} from '@playwright/test'
import JSZip from 'jszip'
import { PNG } from 'pngjs'
import {imageSizeFromBytes} from '@genoffice/pptx-render'
import {syncRedactExt} from '@genoffice/pptx-engine'
import {buildLocalApp} from '../../server/src/app.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'
import {launchTestBrowser} from '../helpers/browser.mjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {password} from '../helpers/identity.mjs'
import {hashProtectionPassword} from '../../../../packages/docx-engine/src/protection.ts'

async function fixture(t, browserArgs) {
  const directory = await mkdtemp(join(tmpdir(),'dyoffice-slide-image-export-'))
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(directory,'key.pem'),'-out',join(directory,'cert.pem'),'-days','1','-subj','/CN=localhost'],{stdio:'pipe'})
  let app,browser
  const server = createServer({key:await readFile(join(directory,'key.pem')),cert:await readFile(join(directory,'cert.pem'))},(req,res)=>app.routing(req,res))
  t.after(async()=>{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await app?.close();await rm(directory,{recursive:true,force:true})})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const origin = 'https://127.0.0.1:'+server.address().port
  const f = await fileFixture(t,{origin,buildApp:false})
  await f.preferences.update(f.alice.token,{language:'en',autoSave:false})
  const slidesHost = {openSession(input){return openIsolatedPptxSession(input,{unsafeTestOnly:true,timeoutMs:60000})}}
  app = await buildLocalApp({db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,origin,csrfKey:f.csrfKey,objectStore:f.objects,slidesHost,nativeSlidesDirectory:process.env.DYOFFICE_TEST_SLIDES_DIST??fileURLToPath(new URL('../../dist-slides/',import.meta.url))})
  browser = browserArgs
    ? await chromium.launch({
      args:browserArgs,
      ...(process.env.DYOFFICE_TEST_CHROMIUM_PATH ? {executablePath:process.env.DYOFFICE_TEST_CHROMIUM_PATH} : {}),
    })
    : await launchTestBrowser()
  const context = await browser.newContext({acceptDownloads:true,ignoreHTTPSErrors:true})
  const page = await context.newPage()
  const csrf = await (await context.request.get(origin+'/api/v1/auth/csrf')).json()
  assert.equal((await context.request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':csrf.csrfToken},data:{username:'alice',password}})).status(),200)
  return {...f,page,origin}
}

async function openDeck({page,origin}, fileId, theme, count=2) {
  await page.goto(origin+'/native-pptx/?fileId='+fileId)
  await expect(page.locator('html')).toHaveAttribute('data-theme',theme)
  await expect(page.locator('.app-main')).toBeVisible({timeout:45000})
  await expect.poll(()=>page.evaluate(async()=> (await window.slidesApi?.getRenderSlides())?.length ?? 0),{timeout:30000}).toBe(count)
}

const deckFixture = new URL('../fixtures/slides/acceptance.pptx',import.meta.url)

test('Web wraps unembedded Calibri using the bundled desktop faces in the editor and downloaded PDF',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS()
  deck.defineLayout({name:'Test',width:10,height:7.5})
  deck.layout='Test'
  const narrow='iiiiiiii iiii',wide='WWWWWW WWWWWW'
  for (const [bold,italic] of [[false,false],[true,false],[false,true],[true,true]]) {
    const slide=deck.addSlide()
    const style={fontFace:'Calibri',fontSize:18,bold,italic,x:1,h:1,margin:0}
    slide.addText(narrow,{...style,y:1,w:82/96})
    slide.addText(wide,{...style,y:3,w:254/96})
  }
  const source=await deck.write({outputType:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'Calibri wrapping.pptx')
  await openDeck(f,file.fileId,'light',4)
  const layouts=await page.evaluate(async()=>{
    const slides=await window.slidesApi.getRenderSlides()
    const ctx=document.createElement('canvas').getContext('2d')
    return Promise.all(slides.map(async slide=>{
      const shapeLines=slide.nodes.filter(node=>node.text && !node.decoration)
        .map(node=>node.text.lines.map(line=>line.runs.map(run=>run.text).join('').trim()))
      const run=slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs)??[]).find(run=>run.text.includes('WW'))
      const cssFont=`${run.italic?'italic':'normal'} ${run.bold?'700':'400'} ${run.fontSizePx*100}px "Carlito GO"`
      await document.fonts.load(cssFont)
      ctx.font=cssFont
      return {shapeLines,width:run.widthPx,drawn:ctx.measureText(run.text).width/100,
        ascent:run.ascentPx,size:run.fontSizePx}
    }))
  })
  for (const row of layouts) {
    assert.deepEqual(row.shapeLines,[[narrow],wide.split(' ')])
    assert.ok(Math.abs(row.width-row.drawn)<1,`worker width ${row.width}, drawn ${row.drawn}`)
    assert.ok(Math.abs(row.ascent-row.size*1950/2048)<0.01,'Carlito OS/2 ascent')
  }
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click()])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const bytes=await readFile(await download.path())
  const {PDFDocument,PDFDict,PDFName}=await import('pdf-lib')
  const structure=await PDFDocument.load(bytes)
  const pdfFonts=['CarlitoGO','CarlitoGO-Bold','CarlitoGO-Italic','CarlitoGO-BoldItalic']
  const task=getDocument({data:new Uint8Array(bytes)})
  try {
    const pdf=await task.promise
    assert.equal(pdf.numPages,4)
    for (let i=1;i<=pdf.numPages;i++) {
      const fonts=structure.getPage(i-1).node.Resources().lookup(PDFName.of('Font'),PDFDict)
      const names=fonts.values().map(ref=>structure.context.lookup(ref,PDFDict).get(PDFName.of('BaseFont'))?.toString())
      assert.ok(names.some(name=>name?.endsWith('+'+pdfFonts[i-1])),names.join(', '))
      const items=(await (await pdf.getPage(i)).getTextContent()).items
      for (const [letter,count] of [['i',1],['W',2]]) {
        const words=items.filter(item=>item.str?.includes(letter))
        assert.equal(new Set(words.map(item=>Math.round(item.transform[5]))).size,count)
        assert.equal(words.map(item=>item.str).join('').replaceAll(' ',''),letter.repeat(12))
      }
    }
  } finally { await task.destroy() }
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  assert.equal(await revision(),file.revision)
  const stage=await page.locator('.stage-rel').boundingBox()
  await page.mouse.dblclick(stage.x+stage.width*1.4/10,stage.y+stage.height*1.5/7.5)
  const editor=page.locator('.slide-text-editor')
  await expect(editor).toBeFocused()
  await editor.press('End')
  await page.keyboard.insertText('!')
  await page.locator('.notes-pane textarea').click()
  await page.keyboard.press('Control+s')
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const xml=await saved.file('ppt/slides/slide1.xml').async('string')
  const editedRun=xml.match(/<a:r>[^]*?<\/a:r>/g)?.find(run=>run.includes('iiii!'))
  assert.match(editedRun??'',/<a:latin typeface="Calibri"/)
  assert.doesNotMatch(xml,/Carlito/)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

async function embedTypeface(deck,family,style,font,id='rId900',part='fonts/acceptance.fntdata') {
  const presPath='ppt/presentation.xml',relsPath='ppt/_rels/presentation.xml.rels'
  const pres=await deck.file(presPath).async('string')
  const face=`<p:embeddedFont><p:font typeface="${family}"/><p:${style} r:id="${id}"/></p:embeddedFont>`
  deck.file(presPath,pres.includes('</p:embeddedFontLst>')?pres.replace('</p:embeddedFontLst>',face+'</p:embeddedFontLst>'):
    pres.replace('</p:presentation>',`<p:embeddedFontLst>${face}</p:embeddedFontLst></p:presentation>`))
  deck.file(relsPath,(await deck.file(relsPath).async('string')).replace('</Relationships>',
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="${part}"/></Relationships>`))
  const ct=await deck.file('[Content_Types].xml').async('string')
  if(!ct.includes('Extension="fntdata"'))deck.file('[Content_Types].xml',ct.replace('</Types>',
    '<Default Extension="fntdata" ContentType="application/x-fontdata"/></Types>'))
  deck.file('ppt/'+part,font)
}

test('PPTX embedded font kerning preserves desktop line breaks in the editor and PDF',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS(), family='Deck Sans', marker='AVATAR To Wa'
  for(let i=0;i<2;i++)deck.addSlide().addText(marker,{
    x:1,y:1,w:167/96,h:1,margin:0,fontFace:family,fontSize:18,
  })
  const zip=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
  // At 18 pt the first slide enables pair kerning, the second disables it.
  for(const [slide,threshold] of [[1,1200],[2,4000]]){
    const path='ppt/slides/slide'+slide+'.xml'
    const xml=await zip.file(path).async('string')
    zip.file(path,xml.replace(/<a:rPr\b([^>]*)>/g,(_,attrs)=>
      '<a:rPr'+attrs.replace(/ kern="[^"]*"/g,'')+' kern="'+threshold+'">'))
  }
  const font=await readFile(new URL('../../../docs/src/renderer/fonts/LiberationSans-Regular.ttf',import.meta.url))
  await embedTypeface(zip,family,'regular',font)
  const source=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'Embedded kerning.pptx')
  await openDeck(f,file.fileId,'light',2)
  const expected=[[marker],['AVATAR To','Wa']]
  const readLines=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides()).map(slide=>
    slide.nodes.find(node=>node.text&&!node.decoration).text.lines.map(line=>line.runs.map(run=>run.text).join('').trim())))
  assert.deepEqual(await readLines(),expected)
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click()])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const pdfTask=getDocument({data:new Uint8Array(await readFile(await download.path()))})
  try {
    const pdf=await pdfTask.promise
    assert.equal(pdf.numPages,2)
    for(const [i,wanted] of expected.entries()){
      const {items}=await (await pdf.getPage(i+1)).getTextContent()
      const rows=new Map()
      for(const item of items.filter(item=>item.str?.trim())){
        const baseline=Math.round(item.transform[5])
        rows.set(baseline,(rows.get(baseline)??'')+item.str)
      }
      assert.deepEqual([...rows.values()].map(row=>row.replaceAll(' ','')),wanted.map(row=>row.replaceAll(' ','')))
    }
  } finally { await pdfTask.destroy() }
  await page.locator('.notes-pane textarea').fill('Keep the text kerning')
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.deepEqual(await saved.file('ppt/fonts/acceptance.fntdata').async('nodebuffer'),font)
  await openDeck(f,file.fileId,'light',2)
  assert.deepEqual(await readLines(),expected)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

for (const [style,family] of [['regular','宋体'],['bold','宋体'],['regular','Calibri']]) {
  test(`Web lays out and draws PPTX text with its embedded font (${style} only, ${family})`,{timeout:120000},
    t=>checkEmbeddedFont(t,style,family))
}

test('PPTX resolves a full-width Japanese run name to its embedded face through save, PDF and presentation mode',{timeout:120000},
  t=>checkEmbeddedFont(t,'regular','MS Pゴシック','ＭＳ Ｐゴシック'))

test('PPTX renders and exports distinct embedded faces with equivalent full-width names',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const zip=await JSZip.loadAsync(await readFile(deckFixture)), marker='iiiiiiiiiiii'
  const families=['MS Pゴシック','ＭＳ Ｐゴシック'], fonts=['LiberationSerif','LiberationMono']
  for(const [i,family] of families.entries()){
    const path=`ppt/slides/slide${i+1}.xml`
    zip.file(path,(await zip.file(path).async('string')).replace('<a:rPr/><a:t>Acceptance title</a:t>',
      `<a:rPr><a:latin typeface="${family}"/></a:rPr><a:t>${marker}</a:t>`))
    const font=await readFile(new URL(`../../../docs/src/renderer/fonts/${fonts[i]}-Regular.ttf`,import.meta.url))
    await embedTypeface(zip,family,'regular',font,'rId'+(900+i),`fonts/face${i}.fntdata`)
  }
  const source=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'Two embedded faces.pptx')
  await openDeck(f,file.fileId,'light')
  const runs=await page.evaluate(async marker=>(await window.slidesApi.getRenderSlides()).map(slide=>
    slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs)??[]).find(run=>run.text===marker)),marker)
  assert.deepEqual(runs.map(run=>run.fontFamily),families)
  assert.ok(runs[1].widthPx>runs[0].widthPx*1.7)
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click()])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:new Uint8Array(await readFile(await download.path())),fontExtraProperties:true})
  try{
    const pdf=await task.promise
    for(const [i,font] of fonts.entries()){
      const slide=await pdf.getPage(i+1)
      await slide.getOperatorList()
      const item=(await slide.getTextContent()).items.find(item=>item.str===marker)
      assert.ok(item)
      assert.ok(slide.commonObjs.get(item.fontName).name.includes(font),`page ${i+1} should use ${font}`)
    }
  }finally{await task.destroy()}
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

async function checkEmbeddedFont(t,style,family,runFamily=family) {
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const fontName=style==='regular'?'LiberationMono-Regular':'LiberationMono-Bold'
  const font=await readFile(new URL(`../../../docs/src/renderer/fonts/${fontName}.ttf`,import.meta.url))
  const marker='iiiiiiiiiiii'
  const deck=await JSZip.loadAsync(await readFile(deckFixture))
  const slidePath='ppt/slides/slide1.xml'
  const slideXml=await deck.file(slidePath).async('string')
  deck.file(slidePath,slideXml.replace(
    '<a:r><a:rPr/><a:t>Acceptance title</a:t></a:r>',
    `<a:r><a:rPr><a:latin typeface="${runFamily}"/></a:rPr><a:t>${marker}</a:t></a:r>`,
  ))
  const fallback=await deck.generateAsync({type:'nodebuffer'})
  await embedTypeface(deck,family,style,font)
  const source=await deck.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'With embedded font.pptx')
  const plain=await importFile(f,f.alice.token,fallback,'Without embedded font.pptx')
  const measureTitle=()=>page.evaluate(async({family,marker})=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const run=slide.nodes.flatMap(node=>node.text?.lines.flatMap(line=>line.runs)??[])
      .find(run=>run.text===marker)
    const ctx=document.createElement('canvas').getContext('2d')
    // Measure at a larger size so pixel rounding does not dominate the comparison.
    ctx.font=`${run.fontSizePx*100}px "${family}"`
    return {layoutWidth:run.widthPx,drawnAdvance:ctx.measureText(marker).width/100,displayFamily:run.fontFamily}
  },{family,marker})
  const browsersHasFont=(target=page)=>target.evaluate(family=>Array.from(document.fonts).some(
    face=>face.family===family&&face.status==='loaded',
  ),family)
  await openDeck(f,plain.file.fileId,'light')
  const {layoutWidth:fallbackWidth}=await measureTitle()
  assert.ok(fallbackWidth>0)
  assert.equal(await browsersHasFont(),false)
  await openDeck(f,file.fileId,'light')
  await expect.poll(browsersHasFont,{timeout:15000}).toBe(true)
  const {layoutWidth,drawnAdvance,displayFamily}=await measureTitle()
  assert.ok(Math.abs(layoutWidth-drawnAdvance)<1,`${style}: worker width ${layoutWidth}, embedded glyph advance ${drawnAdvance}`)
  assert.ok(layoutWidth>fallbackWidth*1.7)
  assert.equal(displayFamily,family)
  const display=await page.evaluate(name=>window.__genofficeDisplayFontFamily(name),displayFamily)
  assert.ok(display.startsWith(`"${family}",`),display)
  await page.locator('.ribbon-tab-file').click()
  const [pdfFile]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click(),
  ])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const pdfTask=getDocument({data:new Uint8Array(await readFile(await pdfFile.path()))})
  try {
    const exported=await pdfTask.promise
    const first=await exported.getPage(1)
    const text=await first.getTextContent()
    const run=text.items.find(item=>item.str===marker)
    assert.ok(run,'embedded-font title must be selectable in the directly downloaded PDF')
    const {PDFDocument,PDFDict,PDFName}=await import('pdf-lib')
    const pdf=await PDFDocument.load(await readFile(await pdfFile.path()))
    const resources=pdf.getPage(0).node.Resources().lookup(PDFName.of('Font'),PDFDict)
    const names=resources.values().map(ref=>pdf.context.lookup(ref,PDFDict).get(PDFName.of('BaseFont'))?.toString())
    assert.ok(names.some(name=>name?.includes(style==='regular'?'LiberationMono':'LiberationMono-Bold')),names.join(', '))
  } finally { await pdfTask.destroy() }
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  const popup=page.waitForEvent('popup')
  await page.getByRole('button',{name:'Open Audience Window',exact:true}).click()
  const audience=await popup
  await expect.poll(()=>browsersHasFont(audience),{timeout:15000}).toBe(true)
  await page.getByRole('button',{name:/End Show/}).click()
  await expect(page.locator('.presenter')).toHaveCount(0)

  await page.locator('.notes-pane textarea').fill('Keep the original embedded face')
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:15000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.deepEqual(await saved.file('ppt/fonts/acceptance.fntdata').async('nodebuffer'),font)
  assert.ok((await saved.file(slidePath).async('string')).includes(`<a:latin typeface="${runFamily}"/>`))
  await openDeck(f,file.fileId,'light')
  await expect.poll(browsersHasFont,{timeout:15000}).toBe(true)
  const stripped=await page.evaluate(async({family,marker})=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(node=>node.text?.lines.some(line=>line.runs.some(run=>run.text===marker)))
    await window.slidesApi.editText({slideIndex:0,sourceId:node.sourceId,paragraphs:[{runs:[{text:'🦔',fontFamily:family}]}]})
    return window.slidesApi.save()
  },{family:runFamily,marker})
  assert.equal(stripped.ok,true)
  await expect.poll(browsersHasFont,{timeout:15000}).toBe(false)
  const edited=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.equal(edited.file('ppt/fonts/acceptance.fntdata'),null)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
}

test('PPTX save keeps shared embedded font data for the unedited slide and exported PDF',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const zip=await JSZip.loadAsync(await readFile(deckFixture))
  const font=await readFile(new URL('../../../docs/src/renderer/fonts/LiberationMono-Regular.ttf',import.meta.url))
  const families=['Title Face','Body Face'], marker='iiiiiiiiiiii'
  const boldPart='ppt/fonts/body-bold.fntdata'
  const boldFont=await readFile(new URL('../../../docs/src/renderer/fonts/LiberationSerif-Bold.ttf',import.meta.url))
  for(const [i,family] of families.entries()){
    const slide='ppt/slides/slide'+(i+1)+'.xml'
    zip.file(slide,(await zip.file(slide).async('string')).replace('<a:rPr/><a:t>Acceptance title</a:t>',
      `<a:rPr><a:latin typeface="${family}"/></a:rPr><a:t>${marker}</a:t>`))
  }
  await embedTypeface(zip,families[0],'regular',font)
  const pres='ppt/presentation.xml',rels='ppt/_rels/presentation.xml.rels',part='ppt/fonts/acceptance.fntdata'
  zip.file(pres,(await zip.file(pres).async('string')).replace('</p:embeddedFontLst>',
    '<p:embeddedFont><p:font typeface="Body Face"/><p:regular r:id="rId901"/><p:bold r:id="rId902"/></p:embeddedFont></p:embeddedFontLst>'))
  zip.file(rels,(await zip.file(rels).async('string')).replace('</Relationships>',
    '<Relationship Id="rId901" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/acceptance.fntdata"/>'+
    '<Relationship Id="rId902" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/body-bold.fntdata"/></Relationships>'))
  zip.file(boldPart,boldFont)
  const source=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'Shared font data.pptx')
  await openDeck(f,file.fileId,'light')
  const bodyWidth=()=>page.evaluate(async marker=>{
    const [,slide]=await window.slidesApi.getRenderSlides()
    return slide.nodes.flatMap(n=>n.text?.lines.flatMap(l=>l.runs)??[]).find(r=>r.text===marker)?.widthPx
  },marker)
  const width=await bodyWidth()
  assert.ok(width>0)
  const result=await page.evaluate(async marker=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(n=>n.text?.lines.some(l=>l.runs.some(r=>r.text===marker)))
    await window.slidesApi.editText({slideIndex:0,sourceId:node.sourceId,paragraphs:[{runs:[{text:'🦔',fontFamily:'Title Face'}]}]})
    return window.slidesApi.save()
  },marker)
  assert.equal(result.ok,true)
  const {revision}=(await f.files.openFile(f.alice.token,file.fileId)).file
  assert.notEqual(revision,file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,revision))
  assert.doesNotMatch(await saved.file(pres).async('string'),/typeface="Title Face"/)
  assert.match(await saved.file(pres).async('string'),/typeface="Body Face"/)
  assert.doesNotMatch(await saved.file(rels).async('string'),/Id="rId900"/)
  assert.match(await saved.file(rels).async('string'),/Id="rId901"/)
  assert.ok(saved.file(part),'the second slide still needs the shared font part')
  assert.deepEqual(await saved.file(part).async('nodebuffer'),font)
  await openDeck(f,file.fileId,'light')
  assert.equal(await bodyWidth(),width)
  // U+2016 is covered by the bold part only. The absent bold-italic part falls back to it.
  const secondSave=await page.evaluate(async marker=>{
    const [,slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(n=>n.text?.lines.some(l=>l.runs.some(r=>r.text===marker)))
    await window.slidesApi.editText({slideIndex:1,sourceId:node.sourceId,paragraphs:[
      {runs:[{text:marker,fontFamily:'Body Face'}]},
      {runs:[{text:'‖',fontFamily:'Body Face',bold:true,italic:true}]},
    ]})
    return window.slidesApi.save()
  },marker)
  assert.equal(secondSave.ok,true)
  const secondRevision=(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  assert.notEqual(secondRevision,revision)
  const edited=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,secondRevision))
  assert.deepEqual(await edited.file(boldPart).async('nodebuffer'),boldFont)
  assert.deepEqual(await edited.file(part).async('nodebuffer'),font)
  await openDeck(f,file.fileId,'light')
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click()])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:new Uint8Array(await readFile(await download.path())),fontExtraProperties:true})
  try{
    const second=await (await task.promise).getPage(2)
    await second.getOperatorList()
    const {items}=await second.getTextContent()
    const item=items.find(item=>item.str===marker),symbol=items.find(item=>item.str==='‖')
    assert.ok(item)
    assert.match(second.commonObjs.get(item.fontName).name,/LiberationMono/)
    assert.ok(symbol)
    assert.match(second.commonObjs.get(symbol.fontName).name,/LiberationSerif-Bold/)
  }finally{await task.destroy()}
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('Web speaker notes warn on reload and save with Ctrl+S while focused',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Focused speaker notes.pptx')
  await openDeck(f,file.fileId,'light')
  const field=page.locator('.notes-pane textarea')
  const save=page.locator('button.qa-btn[aria-label^="Save"]')
  const note='Speaker notes saved without leaving the field'
  await field.click()
  await field.fill(note)
  await expect(save).toBeEnabled()

  const dismissed=page.waitForEvent('dialog').then(async dialog=>{
    assert.equal(dialog.type(),'beforeunload')
    await dialog.dismiss()
  })
  await page.evaluate(()=>{ setTimeout(()=>location.reload(),0) })
  await dismissed
  await expect(field).toHaveValue(note)
  await expect(field).toBeFocused()
  await field.press('Control+s')
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await expect(field).toBeFocused()
  await expect(save).toBeDisabled()

  await page.reload()
  await expect(field).toHaveValue(note)
})

test('Web speaker notes retain overlong drafts across slides and block publishing',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Speaker notes limit.pptx')
  await openDeck(f,file.fileId,'light')
  const field=page.locator('.notes-pane textarea')
  const save=page.locator('button.qa-btn[aria-label^="Save"]')
  const thumbnails=page.locator('.thumb')
  const note='x'.repeat(65_537)
  await field.fill(note)
  await expect(field).toHaveAttribute('aria-invalid','true')
  await expect(page.locator('.notes-error')).toContainText('65536')
  await thumbnails.nth(1).click()
  await thumbnails.nth(1).click({button:'right'})
  await page.getByText('Duplicate Slide',{exact:true}).click()
  await expect(thumbnails).toHaveCount(3)

  await save.click()
  await expect(page.locator('.status-msg')).toContainText('Speaker notes on slide 1')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  await expect(save).toBeEnabled()
  await thumbnails.first().click()
  await expect(field).toHaveValue(note)

  const corrected=note.slice(0,-1)
  await field.fill(corrected)
  await field.press('Control+s')
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await page.reload()
  await expect(thumbnails).toHaveCount(3)
  await expect(field).toHaveValue(corrected)
})

test('Web speaker notes wait for an in-flight write and retain drafts after rejection',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Speaker notes retry.pptx')
  await openDeck(f,file.fileId,'light')
  const field=page.locator('.notes-pane textarea')
  const save=page.locator('button.qa-btn[aria-label^="Save"]')
  const note='Keep this entire note until the server accepts it'
  const applyRoute='**/slides/apply'
  let finishWrite
  const stalled=new Promise(resolve=>{finishWrite=resolve})
  await page.route(applyRoute,async route=>{
    if (route.request().postDataJSON().ops?.[0]?.op!=='setNotes') return route.continue()
    await stalled
    await route.fulfill({status:400,json:{code:'INVALID_TEXT'}})
  })
  try {
    await field.fill(note)
    const write=page.waitForRequest(request=>request.url().endsWith('/slides/apply')&&request.postDataJSON().ops?.[0]?.op==='setNotes')
    await save.click()
    await write
    assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  } finally {
    finishWrite()
  }
  await expect(page.locator('.status-msg')).toContainText('Could not write speaker notes')
  await expect(field).toHaveValue(note)
  await expect(save).toBeEnabled()
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)

  await page.unroute(applyRoute)
  await save.click()
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await page.reload()
  await expect(field).toHaveValue(note)
})

test('Web speaker notes show the accepted text after the initial notes read fails',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Speaker notes read recovery.pptx')
  const notesRoute='**/slides/notes'
  await page.route(notesRoute,route=>route.fulfill({status:500,json:{code:'UNAVAILABLE'}}))
  const failedRead=page.waitForResponse(response=>response.url().endsWith('/slides/notes')&&response.status()===500)
  await openDeck(f,file.fileId,'light')
  await failedRead
  await page.unroute(notesRoute)

  const field=page.locator('.notes-pane textarea')
  const note='Replace notes after a read failure'
  await field.fill(note)
  await field.press('Control+s')
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await expect(field).toHaveValue(note)
  await page.reload()
  await expect(field).toHaveValue(note)
})

test('Web speaker notes include a second slide drafted while the first write is pending',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Speaker notes across slides.pptx')
  await openDeck(f,file.fileId,'light')
  const field=page.locator('.notes-pane textarea')
  const note1='Notes for the first slide'
  const note2='Notes for the next slide'
  let finishWrite
  const stalled=new Promise(resolve=>{finishWrite=resolve})
  await page.route('**/slides/apply',async route=>{
    const op=route.request().postDataJSON().ops?.[0]
    if (op?.op==='setNotes'&&op.target.slide===0) await stalled
    await route.continue()
  })
  try {
    await field.fill(note1)
    const write=page.waitForRequest(request=>request.url().endsWith('/slides/apply')&&request.postDataJSON().ops?.[0]?.op==='setNotes')
    await page.locator('.thumb').nth(1).click()
    await write
    await field.fill(note2)
    await field.press('Control+s')
  } finally {
    finishWrite()
  }
  await expect(page.locator('.status-msg')).toContainText('Saved')
  await page.reload()
  await expect(field).toHaveValue(note1)
  await page.locator('.thumb').nth(1).click()
  await expect(field).toHaveValue(note2)
})

test('PPTX displays modification protection and downloads the unmodified saved version',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const archive=await JSZip.loadAsync(await readFile(deckFixture))
  const presentation='ppt/presentation.xml',xml=await archive.file(presentation).async('string')
  const {hash,salt,spinCount}=await hashProtectionPassword('Synthetic PPTX modify password',1000)
  const verifier=`<p:modifyVerifier algorithmName="SHA-512" hashValue="${hash}" saltValue="${salt}" spinCount="${spinCount}"/>`
  archive.file(presentation,xml.replace('</p:presentation>',verifier+'</p:presentation>'))
  const original=await archive.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,original,'write-protected.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  await expect(page.getByText('Write-protected presentation',{exact:true})).toBeVisible()
  await page.locator('.ribbon-tab-file').click()
  await expect(page.locator('.dyoffice-slides-download')).toBeDisabled()
  const [download]=await Promise.all([
    page.waitForEvent('download'),page.locator('.dyoffice-slides-download-saved').click(),
  ])
  assert.equal(download.suggestedFilename(),'write-protected.pptx')
  assert.deepEqual(await readFile(await download.path()),original)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)

  await page.getByRole('button',{name:'Enter modification password',exact:true}).click()
  const field=page.getByLabel('Modification password',{exact:true})
  const unlock=page.getByRole('button',{name:'Unlock editing',exact:true})
  await field.fill('Incorrect password')
  await unlock.click()
  await expect(page.getByText('Incorrect modification password.',{exact:true})).toBeVisible()
  await expect(page.getByText('Write-protected presentation',{exact:true})).toBeVisible()
  await field.fill('Synthetic PPTX modify password')
  await unlock.click()
  await expect(page.getByText('Write-protected presentation',{exact:true})).toHaveCount(0)
  await page.locator('.ribbon-tab-file').click()
  await expect(page.locator('.dyoffice-slides-download')).toBeEnabled()
  assert.equal(await page.evaluate(async()=>{
    await window.slidesApi.setNotes({slideIndex:0,text:'Edited after entering the modification password'})
    return (await window.slidesApi.save()).ok
  }),true)
  const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
  assert.notEqual(saved.revision,file.revision)
  const edited=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,saved.revision))
  assert.ok((await edited.file(presentation).async('string')).includes(verifier))
  await page.reload()
  await expect(page.getByText('Write-protected presentation',{exact:true})).toBeVisible()
  await expect.poll(()=>page.evaluate(()=>window.slidesApi?.getNotes(0))).toBe('Edited after entering the modification password')
})

test('PPTX exports the same visible-slide PNG and JPEG images in both UI themes without committing', {timeout:120000}, async t => {
  const f = await fixture(t), {page} = f
  const zip = await JSZip.loadAsync(await readFile(deckFixture))
  const second = 'ppt/slides/slide2.xml'
  zip.file(second,(await zip.file(second).async('string')).replace(/<p:sld(?=\s)/,"<p:sld show = 'false'"))
  const original = await zip.generateAsync({type:'nodebuffer'})
  const initial = (await importFile(f,f.alice.token,original,'Quarterly deck.pptx')).file
  const lightImages = new Map()
  for (const theme of ['light','dark']) {
    await f.preferences.update(f.alice.token,{theme})
    await openDeck(f,initial.fileId,theme)
    const visible = await page.evaluate(async()=>{
      const slides = await window.slidesApi.getRenderSlides()
      return slides.filter(slide=>!slide.hidden).map(({widthPx,heightPx})=>({widthPx,heightPx}))
    })
    assert.equal(visible.length,1,'fixture must have one visible and one hidden slide')

    await page.getByText('Slide Show',{exact:true}).first().click()
    await page.getByRole('button',{name:'From Beginning',exact:true}).click()
    await expect(page.locator('.ss-counter')).toHaveText('1 / 1')
    await page.keyboard.press('Escape')

    for (const format of ['png','jpg']) {
      await page.locator('.ribbon-tab-file').click()
      const [download] = await Promise.all([
        page.waitForEvent('download',{timeout:12000}),
        page.getByRole('button',{name:new RegExp('^Export as '+format.toUpperCase())}).click(),
      ])
      assert.equal(download.suggestedFilename(),'Quarterly deck-'+format+'.zip')
      const images = await JSZip.loadAsync(await readFile(await download.path()))
      const name = 'Quarterly deck-01.'+format
      assert.deepEqual(Object.keys(images.files),[name])
      const payload = await images.file(name).async('uint8array')
      assert.equal(payload[0],format==='png'?0x89:0xff)
      const size = imageSizeFromBytes(payload)
      assert.equal(size.w,Math.round(visible[0].widthPx*2))
      assert.equal(size.h,Math.round(visible[0].heightPx*2))
      if (theme==='light') lightImages.set(format,payload)
      else assert.deepEqual(payload,lightImages.get(format),format+' export changed with the UI theme')
    }
  }
  assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,initial.fileId,initial.revision),original)
})

test('PPTX writes visible slide images into the chosen folder and retries a failed page',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS()
  for(const color of ['FF0000','00FF00','0000FF'])deck.addSlide().background={color}
  const zip=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
  const hidden='ppt/slides/slide2.xml'
  zip.file(hidden,(await zip.file(hidden).async('string')).replace(/<p:sld(?=\s)/,'<p:sld show="0"'))
  const original=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,original,'CON.Portfolio.pptx')
  await page.addInitScript(()=>{
    window.showDirectoryPicker=async options=>{
      window.pickDetails=[options.mode,navigator.userActivation.isActive]
      if(window.cancelFolder)throw new DOMException('Cancelled','AbortError')
      const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures',{create:true})
      window.imageWrites=[]
      window.imageCloses=[]
      return {name:dir.name,async getFileHandle(name,options){
        const file=await dir.getFileHandle(name,options)
        if(!options?.create)return file
        window.imageWrites.push(name)
        const fail=window.failSecond&&window.imageWrites.length===2
        return {async createWritable(){
          const writer=await file.createWritable()
          return {
            async write(bytes){await writer.write(bytes);if(fail)throw Error('Disk full')},
            abort:()=>writer.abort(),
            async close(){await writer.close();window.imageCloses.push(name)},
          }
        }}
      }}
    }
  })
  await openDeck(f,file.fileId,'light',3)
  const sizes=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())
    .filter(slide=>!slide.hidden).map(slide=>[Math.round(slide.widthPx*2),Math.round(slide.heightPx*2)]))
  const save=async format=>{
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name:'Save '+format+' images to folder…',exact:true}).click({timeout:5000})
  }
  const downloads=[]
  page.on('download',value=>downloads.push(value.suggestedFilename()))
  await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures',{create:true})
    for(const name of ['Keep.txt','_CON.Portfolio-02.png']){
      const writer=await (await dir.getFileHandle(name,{create:true})).createWritable()
      await writer.write('Keep me');await writer.close()
    }
    window.cancelFolder=true
  })
  const entries=()=>page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
    const names=[]
    for await(const name of dir.keys())names.push(name)
    return names.sort()
  })
  await save('PNG')
  assert.deepEqual(await entries(),['Keep.txt','_CON.Portfolio-02.png'])
  await page.evaluate(()=>{window.cancelFolder=false;window.failSecond=true})
  await save('PNG')
  await expect(page.locator('.status-msg')).toContainText('1 / 2')
  await expect(page.locator('.status-msg')).toContainText('_CON.Portfolio (2)-02.png: Disk full')
  assert.deepEqual(await page.evaluate(()=>window.imageWrites),['_CON.Portfolio-01.png','_CON.Portfolio (2)-02.png'])
  assert.equal(await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
    return (await (await dir.getFileHandle('_CON.Portfolio-02.png')).getFile()).text()
  }),'Keep me')
  await page.evaluate(()=>{window.failSecond=false})
  const savedNames={}
  for(const format of ['PNG','JPEG']){
    const ext=format==='PNG'?'png':'jpg'
    await save(format)
    // A previous success can still have the same status text. Wait for
    // the writer to close the new files, not for the old status to match.
    await expect.poll(()=>page.evaluate(ext=>(window.imageCloses??[]).filter(name=>name.endsWith('.'+ext)).length,ext)).toBe(2)
    await expect(page.locator('.status-msg')).toContainText('Exported 2 images to Pictures')
    const names=await page.evaluate(()=>window.imageCloses)
    assert.equal(names.length,2)
    assert.notEqual(names[0],names[1])
    assert.deepEqual(names.map(name=>name.replace(/ [(][0-9]+[)](?=-0[12][.])/g,'')),
      ['_CON.Portfolio-01.'+ext,'_CON.Portfolio-02.'+ext])
    if(ext==='png')assert.ok(names.every(name=>!['_CON.Portfolio-01.png','_CON.Portfolio-02.png'].includes(name)))
    savedNames[ext]=names
    for(const [index,expected] of [[1,[255,0,0]],[2,[0,0,255]]]){
      const result=await page.evaluate(async name=>{
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
        const file=await (await dir.getFileHandle(name)).getFile()
        const bitmap=await createImageBitmap(file)
        const canvas=document.createElement('canvas')
        canvas.width=canvas.height=1
        const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0,1,1,0,0,1,1)
        const result={size:[bitmap.width,bitmap.height],rgb:[...ctx.getImageData(0,0,1,1).data].slice(0,3),signature:[...new Uint8Array(await file.slice(0,2).arrayBuffer())]}
        bitmap.close();return result
      },names[index-1])
      assert.deepEqual(result.size,sizes[index-1])
      assert.deepEqual(result.signature,ext==='png'?[137,80]:[255,216])
      assert.ok(result.rgb.every((channel,i)=>Math.abs(channel-expected[i])<=2))
    }
  }
  assert.deepEqual(await page.evaluate(()=>window.pickDetails),['readwrite',true])
  assert.equal(await page.evaluate(async()=>{
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
    const prior=['Keep.txt','_CON.Portfolio-02.png']
    return (await Promise.all(prior.map(async name=>(await (await dir.getFileHandle(name)).getFile()).text()))).join('|')
  }),'Keep me|Keep me')
  assert.deepEqual(downloads,[])
  for(const ext of ['png','jpg']){
    await page.locator('.ribbon-tab-file').click()
    const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:new RegExp('^Export as '+ext.toUpperCase())}).click()])
    assert.equal(download.suggestedFilename(),'_CON.Portfolio-'+ext+'.zip')
    const archive=await JSZip.loadAsync(await readFile(await download.path()))
    const names=['01','02'].map(n=>'_CON.Portfolio-'+n+'.'+ext)
    assert.deepEqual(Object.keys(archive.files),names)
    for(const [i,name] of names.entries()){
      const bytes=await page.evaluate(async name=>{
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('Pictures')
        return Array.from(new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer()))
      },savedNames[ext][i])
      assert.deepEqual(await archive.file(name).async('nodebuffer'),Buffer.from(bytes))
    }
  }
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('PPTX image ZIPs from a 255-byte presentation name extract to disk', {timeout:90000}, async t => {
  const f = await fixture(t), {page} = f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const stem = '报'.repeat(81)+'🧾'
  const sourceName = stem+'表.pptx'
  assert.equal(Buffer.byteLength(sourceName),255)
  const {file} = await importFile(f,f.alice.token,await readFile(deckFixture),sourceName)
  await openDeck(f,file.fileId,'light')
  for (const format of ['png','jpg']) {
    const directory = await mkdtemp(join(tmpdir(),'dyoffice-extracted-slides-'))
    t.after(()=>rm(directory,{recursive:true,force:true}))
    await page.locator('.ribbon-tab-file').click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button',{name:new RegExp('^Export as '+format.toUpperCase())}).click(),
    ])
    execFileSync('python3',['-m','zipfile','-e',await download.path(),directory])
    const names = await readdir(directory)
    assert.deepEqual(names.sort(),[stem+'-01.'+format,stem+'-02.'+format])
    for (const name of names) {
      const image = await readFile(join(directory,name))
      assert.equal(image[0],format==='png'?0x89:0xff)
    }
    assert.equal(download.suggestedFilename(),stem+'-'+format+'.zip')
  }
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('PPTX export waits for visible pictures, reports a decode failure and retries the unchanged deck', {timeout:90000}, async t => {
  const f = await fixture(t), {page} = f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const zip = await JSZip.loadAsync(await readFile(deckFixture))
  const colors = [[24,172,86,255],[192,81,28,255]]
  const urls = []
  for (const [i,color] of colors.entries()) {
    const png = new PNG({width:1,height:1})
    png.data.set(color)
    const ext = i===0?'gif':'png'
    const bytes = i===0 ? Buffer.from('R0lGODdhCAAIAIEAABisVgAAAAAAAAAAACwAAAAACAAIAAAIDwABCBxIsKDBgwgTKkwYEAA7','base64') : PNG.sync.write(png)
    if (ext==='gif') bytes.set(color.slice(0,3),13)
    urls.push('data:image/'+ext+';base64,'+bytes.toString('base64'))
    const name = 'bg'+i+'.'+ext
    zip.file('ppt/media/'+name,bytes)
    const slide = 'ppt/slides/slide'+(i+1)+'.xml'
    const rels = 'ppt/slides/_rels/slide'+(i+1)+'.xml.rels'
    const background = '<p:bg><p:bgPr><a:blipFill><a:blip r:embed="bg"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg>'
    let xml = (await zip.file(slide).async('string')).replace('<p:spTree>',background+'<p:spTree>')
    if (i===1) xml=xml.replace('<p:sld ','<p:sld show="0" ')
    zip.file(slide,xml)
    zip.file(rels,(await zip.file(rels).async('string')).replace('</Relationships>',
      '<Relationship Id="bg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/'+name+'"/></Relationships>'))
  }
  zip.file('[Content_Types].xml',(await zip.file('[Content_Types].xml').async('string')).replace('</Types>','<Default Extension="png" ContentType="image/png"/><Default Extension="gif" ContentType="image/gif"/></Types>'))
  const original = await zip.generateAsync({type:'nodebuffer'})
  const {file} = await importFile(f,f.alice.token,original,'Pictures.pptx')
  await page.addInitScript(urls=>{
    if(window!==window.top)return
    const proto=HTMLImageElement.prototype
    const source=Object.getOwnPropertyDescriptor(proto,'src')
    const held = new Map()
    window.heldPictures = held
    Object.defineProperty(proto,'src',{...source,set(value){
      if (urls.includes(value)) held.set(value,ok=>source.set.call(this,ok?value:'data:image/png;base64,AA=='))
      else source.set.call(this,value)
    }})
  },urls)
  await openDeck(f,file.fileId,'light')
  await expect.poll(()=>page.evaluate(()=>window.heldPictures.size)).toBe(2)
  const downloads=[]
  page.on('download',item=>downloads.push(item))
  const fileAction=async name=>{
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name}).click()
  }
  const failVisible=async()=>{
    await expect.poll(()=>page.evaluate(()=>window.heldPictures.size)).toBe(2)
    await page.evaluate(url=>{
      window.heldPictures.get(url)(false)
      window.heldPictures.delete(url)
    },urls[0])
  }
  for (const [action,failure] of [
    [/^Export as PNG/,/Image export failed/],
    ['Export as PDF…',/PDF export failed/],
    ['Save as searchable PDF…',/Print failed/],
  ]) {
    await fileAction(action)
    await failVisible()
    await expect(page.locator('.status-msg')).toContainText(failure)
    assert.equal(downloads.length,0)
  }
  await fileAction('Export as Video (MP4)…')
  const video=page.locator('.export-video-dialog')
  await video.getByRole('button',{name:'Create Video',exact:true}).click()
  await expect.poll(()=>page.evaluate(()=>window.heldPictures.size)).toBe(2)
  await video.getByRole('button',{name:'Cancel',exact:true}).click()
  await expect(video).toBeHidden()
  assert.equal(downloads.length,0)
  await fileAction(/^Export as PNG/)
  const [download] = await Promise.all([
    page.waitForEvent('download',{timeout:12000}),
    page.evaluate(url=>window.heldPictures.get(url)(true),urls[0]),
  ])
  const archive = await JSZip.loadAsync(await readFile(await download.path()))
  assert.deepEqual(Object.keys(archive.files),['Pictures-01.png'])
  const rendered=PNG.sync.read(await archive.file('Pictures-01.png').async('nodebuffer'))
  const offset=(Math.floor(rendered.height*0.75)*rendered.width+Math.floor(rendered.width*0.75))*4
  assert.deepEqual([...rendered.data.subarray(offset,offset+4)],colors[0])
  const [pdfDownload]=await Promise.all([
    page.waitForEvent('download'),
    fileAction('Export as PDF…'),
  ])
  const pdfBytes=await readFile(await pdfDownload.path())
  const {renderPdfPages}=await import('../../server/src/pdf/raster.mjs')
  assert.match((await renderPdfPages(pdfBytes)).pages[0].text,/Acceptance title/)
  const {renderPagePreviewPng}=await import('../../../pdf/src/main/image-edit.ts')
  const {PDFDocument}=await import('pdf-lib')
  async function checkBackground(bytes){
    const pdf=await PDFDocument.load(bytes)
    const {width,height}=pdf.getPage(0).getSize()
    let pixel
    await renderPagePreviewPng(bytes,{pageIndex:0,clip:{x:width*0.75,y:height*0.75,width:4,height:4},pxWidth:4,rotate:0,excludeRects:[]},bgra=>{
      pixel=[bgra[2],bgra[1],bgra[0],bgra[3]]
      return Buffer.alloc(0)
    })
    assert.deepEqual(pixel,colors[0])
  }

  await captureSlidePrint(page,{damageFirstImage:true})
  await fileAction('Save as searchable PDF…')
  await expect(page.locator('.status-msg')).toContainText(/Print failed:.*decod/i,{timeout:15000})
  assert.equal(await page.evaluate(()=>window.printedSlides),undefined)
  await fileAction('Save as searchable PDF…')
  await expect.poll(()=>page.evaluate(()=>window.printedSlides?.title),{timeout:25000}).toBe('Pictures')
  const printed=await page.context().newPage()
  try{
    await printed.setContent(await page.evaluate(()=>window.printedSlides.html))
    const bytes=await printed.pdf({printBackground:true,preferCSSPageSize:true})
    await checkBackground(bytes)
  }finally{await printed.close()}
  await checkBackground(pdfBytes)

  await page.locator('.ribbon-tab-file').click()
  await page.getByRole('button',{name:/^Print…/}).click()
  const dialog=page.getByRole('dialog',{name:'Print',exact:true})
  const print=dialog.getByRole('button',{name:'Print',exact:true})
  const hidden=dialog.getByRole('checkbox',{name:'Print hidden slides',exact:true})
  await expect(print).toBeEnabled()
  await hidden.check()
  await expect(print).toBeDisabled()
  await hidden.uncheck()
  await expect(print).toBeEnabled()
  await hidden.check()
  await page.evaluate(url=>window.heldPictures.get(url)(true),urls[1])
  await expect(print).toBeEnabled()
  const preview=dialog.frameLocator('iframe').locator('.page img')
  await expect(preview).toHaveCount(2)
  const pixel=await preview.nth(1).evaluate(async img=>{
    await img.decode()
    const canvas=document.createElement('canvas')
    const ctx=canvas.getContext('2d')
    ctx.drawImage(img,0,0)
    return [...ctx.getImageData(0,0,1,1).data]
  })
  assert.deepEqual(pixel,colors[1])
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('PPTX saves authored shape colors and reopens editable objects in both UI themes', {timeout:120000}, async t => {
  const f = await fixture(t), {page} = f
  const original = await readFile(deckFixture)
  const before = await JSZip.loadAsync(original)
  const label = 'F15 native shape'
  const initialColor = '#A14173', nextColor = '#17B382'

  for (const theme of ['light','dark']) {
    await f.preferences.update(f.alice.token,{theme})
    const name = `Shape color ${theme}.pptx`
    const initial = (await importFile(f,f.alice.token,original,name)).file
    await openDeck(f,initial.fileId,theme)
    const inserted = await page.evaluate(({label,initialColor})=>window.slidesApi.addElement({
      slideIndex:0,kind:'rect',xPx:40,yPx:60,wPx:280,hPx:70,fitWidthPx:960,text:label,fillColor:initialColor,
    }),{label,initialColor})
    assert.ok(inserted?.sourceId)
    assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)

    await page.locator('.ribbon-tab-file').click()
    const [download] = await Promise.all([
      page.waitForEvent('download',{timeout:20000}),
      page.locator('.dyoffice-slides-download').click(),
    ])
    assert.equal(download.suggestedFilename(),name)
    const current = (await f.files.openFile(f.alice.token,initial.fileId)).file
    assert.notEqual(current.revision,initial.revision)
    const downloaded = await readFile(await download.path())
    assert.deepEqual(downloaded,await f.files.readFile(f.alice.token,current.fileId,current.revision))
    const archive = await JSZip.loadAsync(downloaded)
    const slide = await archive.file('ppt/slides/slide1.xml').async('string')
    const shape = [...slide.matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)].map(([markup])=>markup).find(markup=>markup.includes(label))
    assert.ok(shape)
    assert.match(shape,/<a:prstGeom prst="rect"/)
    assert.match(shape,/<a:solidFill><a:srgbClr val="A14173"\/><\/a:solidFill>/)
    for (const part of ['ppt/slides/slide2.xml','ppt/theme/theme1.xml']) {
      assert.deepEqual(await archive.file(part).async('nodebuffer'),await before.file(part).async('nodebuffer'),part)
    }

    await openDeck(f,initial.fileId,theme)
    const reopened = await page.evaluate(async label=>{
      const [first] = await window.slidesApi.getRenderSlides()
      return first.nodes.find(node=>node.text?.lines.some(line=>line.runs.map(run=>run.text).join('')===label))
    },label)
    assert.equal(reopened?.type,'shape')
    assert.equal(reopened.fill?.color?.toUpperCase(),initialColor)
    const editedFill = await page.evaluate(async ({sourceId,nextColor})=>{
      const slide = await window.slidesApi.editFill({slideIndex:0,sourceId,fill:nextColor})
      return slide?.nodes.find(node=>node.sourceId===sourceId)?.fill
    },{sourceId:reopened.sourceId,nextColor})
    assert.equal(editedFill?.color?.toUpperCase(),nextColor)
    assert.deepEqual(await f.files.readFile(f.alice.token,initial.fileId,initial.revision),original)
  }
})


test('PPTX thumbnail menus copy and paste an editable slide that survives saving and reloading',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  const original=await readFile(deckFixture)
  const initial=(await importFile(f,f.alice.token,original,'Clipboard deck.pptx')).file
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,initial.fileId,'light')
  const label='ClipboardRoundTrip'
  const added=await page.evaluate(text=>window.slidesApi.addElement({
    slideIndex:0,kind:'textbox',xPx:120,yPx:100,wPx:280,hPx:60,fitWidthPx:960,text,
  }),label)
  assert.ok(added?.sourceId)
  const note='Speaker notes preserved by copying'
  await page.evaluate(async ({note,sourceId})=>{
    await window.slidesApi.setNotes({slideIndex:0,text:note})
    await window.slidesApi.setLink({slideIndex:0,sourceId,target:{kind:'slide',slideIndex:1}})
  },{note,sourceId:added.sourceId})
  assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(0)),note)

  await page.locator('.thumb').nth(0).click({button:'right'})
  await page.getByText('Copy Slide',{exact:true}).click()
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.hasSlideClipboard())).toBe(true)
  await page.locator('.thumb').nth(1).click({button:'right'})
  await page.getByText('Paste Slide',{exact:true}).click()
  await expect(page.locator('.thumb')).toHaveCount(3)
  const copied=await page.evaluate(async text=>{
    const slides=await window.slidesApi.getRenderSlides()
    return slides[2].nodes.find(node=>node.text?.lines.some(line=>line.runs.map(run=>run.text).join('')===text))
  },label)
  assert.ok(copied?.sourceId)
  assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(2)),note)
  assert.deepEqual(await page.evaluate(async()=>{
    return (await window.slidesApi.getSlideLinks(2)).map(link=>link.target)
  }),[{kind:'slide',slideIndex:1}])
  const edited='EditedClipboardSlide'
  await page.evaluate(({sourceId,text})=>window.slidesApi.editText({
    slideIndex:2,sourceId,paragraphs:[{runs:[{text}]}],
  }),{sourceId:copied.sourceId,text:edited})
  const saved=await page.evaluate(()=>window.slidesApi.save())
  assert.equal(saved.ok,true,JSON.stringify(saved))
  const current=(await f.files.openFile(f.alice.token,initial.fileId)).file
  assert.notEqual(current.revision,initial.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,initial.fileId,initial.revision),original)
  const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,current.fileId,current.revision))
  assert.match(await archive.file('ppt/slides/slide3.xml').async('string'),/EditedClipboardSlide/)
  await page.reload()
  await expect(page.locator('.thumb')).toHaveCount(3,{timeout:45000})
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.getNotes(2))).toBe(note)
  assert.deepEqual(await page.evaluate(async()=>{
    return (await window.slidesApi.getSlideLinks(2)).map(link=>link.target)
  }),[{kind:'slide',slideIndex:1}])
  const stillEditable=await page.evaluate(async text=>{
    const slides=await window.slidesApi.getRenderSlides()
    return !!slides[2].nodes.find(node=>node.sourceId&&node.text?.lines.some(line=>line.runs.map(run=>run.text).join('')===text))
  },edited)
  assert.equal(stillEditable,true)

  await page.locator('.thumb').nth(2).click({button:'right'})
  await page.getByText('Duplicate Slide',{exact:true}).click()
  await expect(page.locator('.thumb')).toHaveCount(4)
  assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(3)),note)
  const updatedNote='Only on the duplicate'
  const duplicateSave=await page.evaluate(async text=>{
    if(!await window.slidesApi.setNotes({slideIndex:3,text}))return null
    return window.slidesApi.save()
  },updatedNote)
  assert.equal(duplicateSave?.ok,true,JSON.stringify(duplicateSave))
  await page.reload()
  await expect(page.locator('.thumb')).toHaveCount(4,{timeout:45000})
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.getNotes(3))).toBe(updatedNote)
  assert.equal(await page.evaluate(()=>window.slidesApi.getNotes(2)),note)
})

test('PPTX keeps existing jumps to a slide cut and pasted back into its own deck',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Cut link.pptx')
  await openDeck(f,file.fileId,'light')
  await page.evaluate(async()=>{
    const node=await window.slidesApi.addElement({
      slideIndex:0,kind:'textbox',xPx:90,yPx:90,wPx:225,hPx:70,fitWidthPx:960,text:'Jump to the cut slide',
    })
    await window.slidesApi.setLink({slideIndex:0,sourceId:node.sourceId,target:{kind:'slide',slideIndex:1}})
  })
  const targets=()=>page.evaluate(async()=> (await window.slidesApi.getSlideLinks(0)).map(link=>link.target))
  const expected=[{kind:'slide',slideIndex:1}]
  assert.deepEqual(await targets(),expected)
  const thumbnails=page.locator('.thumb')
  await thumbnails.nth(1).click({button:'right'})
  await page.getByText('Cut Slide',{exact:true}).click()
  await expect(thumbnails).toHaveCount(1)
  await thumbnails.first().click({button:'right'})
  await page.getByText('Paste Slide',{exact:true}).click()
  await expect(thumbnails).toHaveCount(2)
  assert.deepEqual(await targets(),expected)
  assert.equal((await page.evaluate(()=>window.slidesApi.save())).ok,true)
  await openDeck(f,file.fileId,'light')
  assert.deepEqual(await targets(),expected)
})

test('PPTX keeps the section of a middle slide cut and pasted back at its original position',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {openPptx,insertBlankSlide,setSections,savePptx}=await import('@genoffice/pptx-engine')
  const deck=await openPptx(await readFile(deckFixture))
  assert.ok(insertBlankSlide(deck,1))
  const sections=['First','Cut target','Last'].map((name,index)=>({
    id:`{00000000-0000-4000-8000-00000000000${index+1}}`,name,slideIndices:[index],
  }))
  setSections(deck,sections)
  const {file}=await importFile(f,f.alice.token,Buffer.from(await savePptx(deck)),'Cut section.pptx')
  await openDeck(f,file.fileId,'light',3)
  const thumbnails=page.locator('.thumb')
  await expect(thumbnails).toHaveCount(3)
  const actual=()=>page.evaluate(()=>window.slidesApi.getSections())
  assert.deepEqual(await actual(),sections)
  await thumbnails.nth(1).click({button:'right'})
  await page.getByText('Cut Slide',{exact:true}).click()
  await expect(thumbnails).toHaveCount(2)
  await thumbnails.first().click({button:'right'})
  await page.getByText('Paste Slide',{exact:true}).click()
  await expect(thumbnails).toHaveCount(3)
  assert.deepEqual(await actual(),sections)
  assert.equal((await page.evaluate(()=>window.slidesApi.save())).ok,true)
  await openDeck(f,file.fileId,'light',3)
  await expect(thumbnails).toHaveCount(3)
  assert.deepEqual(await actual(),sections)
})

test('Web PowerPoint keeps the AutoSave override with its original deck and account',{timeout:120000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  await f.preferences.update(f.bob.token,{language:'en',theme:'light',autoSave:false})
  const bytes=await readFile(deckFixture)
  const first=(await importFile(f,f.alice.token,bytes,'First deck.pptx')).file
  const second=(await importFile(f,f.alice.token,bytes,'Second deck.pptx')).file
  const other=(await importFile(f,f.bob.token,bytes,'Other account.pptx')).file
  const toggle=page.locator('.autosave-toggle input')
  await openDeck(f,first.fileId,'light')
  await expect(toggle).not.toBeChecked()
  await page.locator('.autosave-toggle').click()
  await expect(toggle).toBeChecked()
  await openDeck(f,second.fileId,'light')
  await expect(toggle).not.toBeChecked()
  await openDeck(f,first.fileId,'light')
  await expect(toggle).toBeChecked()

  const notes='Persisted with the deck AutoSave override'
  await page.locator('.notes-pane textarea').fill(notes)
  await page.locator('.thumb').first().click()
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')))
  const revision=async()=> (await f.files.openFile(f.alice.token,first.fileId)).file.revision
  await expect.poll(revision,{timeout:15000}).not.toBe(first.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,first.fileId,await revision()))
  const noteParts=await Promise.all(saved.file(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map(part=>part.async('string')))
  assert.ok(noteParts.some(xml=>xml.includes(notes)))
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.isDirty())).toBe(false)
  await openDeck(f,first.fileId,'light')
  await expect(page.locator('.notes-pane textarea')).toHaveValue(notes)

  const request=page.context().request
  const csrf=async()=> (await(await request.get(origin+'/api/v1/auth/csrf')).json()).csrfToken
  assert.equal((await request.post(origin+'/api/v1/auth/logout',{headers:{origin,'x-csrf-token':await csrf()}})).status(),204)
  assert.equal((await request.post(origin+'/api/v1/auth/login',{headers:{origin,'x-csrf-token':await csrf()},data:{username:'bob',password}})).status(),200)
  await openDeck(f,other.fileId,'light')
  await expect(toggle).not.toBeChecked()
})

test('Web PowerPoint AI Beautify attaches only eligible slide screenshots for the selected model',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',showAssistant:true,autoSave:false})
  const deck=await JSZip.loadAsync(await readFile(deckFixture))
  const slide='ppt/slides/slide2.xml'
  const originalRun='<a:rPr/><a:t>Acceptance title</a:t>'
  const xml=await deck.file(slide).async('string')
  assert.ok(xml.includes(originalRun))
  deck.file(slide,xml.replace(originalRun,syncRedactExt('<a:rPr/>','a:rPr','Fixture withholding')+'<a:t>Withhold this fixture text</a:t>'))
  const original=await deck.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,original,'Beautify.pptx')
  await page.route('**/api/v1/ai/catalog',route=>route.fulfill({json:{entries:[
    {id:'vision',label:'Vision',model:'gpt-4o',providerId:'openai'},
    {id:'text',label:'Text only',model:'deepseek-v4-pro',providerId:'deepseek'},
  ],defaultId:'vision'}}))
  const requests=[]
  await page.route('**/api/v1/ai/turns',route=>{
    const request=route.request().postDataJSON()
    const n=requests.push(request)
    return route.fulfill({contentType:'text/event-stream',body:`event: delta\ndata: {"text":"Beautify reply ${n}"}\n\nevent: done\ndata: {}\n\n`})
  })
  await openDeck(f,file.fileId,'light')
  const beautify=async n=>{
    await page.locator('.ribbon').getByRole('button',{name:'AI Beautify',exact:true}).click()
    await expect(page.getByText(`Beautify reply ${n}`,{exact:true})).toBeVisible()
    const request=requests[n-1]
    return {model:request.modelId,message:request.request.messages.findLast(item=>item.role==='user')}
  }
  const selectModel=async name=>{
    await page.locator('.ai-model-chip').click()
    await page.getByRole('option',{name,exact:true}).click()
  }

  const visual=await beautify(1)
  assert.equal(visual.model,'vision')
  assert.match(visual.message.text,/current rendering of this slide, slideIndex 0/)
  assert.equal(visual.message.images?.length,1)
  assert.equal(visual.message.images[0].mime,'image/png')
  const image=PNG.sync.read(Buffer.from(visual.message.images[0].base64,'base64'))
  assert.ok(image.width>100&&image.height>100)

  await selectModel('deepseek-v4-pro')
  const text=await beautify(2)
  assert.equal(text.model,'text')
  assert.equal(text.message.images,undefined)
  assert.doesNotMatch(text.message.text,/Attached image/)

  await selectModel('gpt-4o')
  await page.locator('.thumb').nth(1).click()
  const withheld=await beautify(3)
  assert.equal(withheld.model,'vision')
  assert.equal(withheld.message.images,undefined)
  assert.match(withheld.message.text,/contains text withheld from you/)
  assert.equal(requests.length,3)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('Web PowerPoint pastes a native clipboard picture when async clipboard reads are denied',{timeout:90000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Clipboard picture.pptx')
  await openDeck(f,file.fileId,'light')
  const nodes=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes)
  const count=(await nodes()).length
  const picture=new PNG({width:4,height:3})
  for(let i=0;i<picture.data.length;i+=4)picture.data.set([35,80,170,255],i)
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})
  await page.bringToFront()
  await page.evaluate(async(base64)=>{
    const bytes=Uint8Array.from(atob(base64),value=>value.charCodeAt(0))
    await navigator.clipboard.write([new ClipboardItem({
      'image/png':new Blob([bytes],{type:'image/png'}),
      'text/plain':new Blob(['Image source URL'],{type:'text/plain'}),
    })])
    Object.defineProperty(navigator.clipboard,'read',{value:async()=>{throw new DOMException('Clipboard read denied','NotAllowedError')}})
  },PNG.sync.write(picture).toString('base64'))
  await page.locator('.thumb').first().click()
  await page.keyboard.press('ControlOrMeta+v')
  await expect.poll(async()=> (await nodes()).slice(count).map(node=>node.type),{timeout:12000}).toEqual(['picture'])
  // Browsers can also supply the original file in the paste event.
  await page.evaluate(async()=>{
    const canvas=document.createElement('canvas')
    canvas.width=8;canvas.height=6
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#ff0000';ctx.fillRect(0,0,8,6)
    const webp=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',1))
    const transfer=new DataTransfer()
    transfer.setData('text/plain','Image caption')
    transfer.items.add(new File([webp],'clipboard-file',{type:'application/octet-stream'}))
    document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))
  })
  const pasted=async()=> (await nodes()).slice(count).map(node=>node.type)
  await expect.poll(pasted).toEqual(['picture','picture'])
  await page.getByRole('button',{name:'Insert',exact:true}).click()
  const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'Pictures',exact:true}).click()])
  await picker.setFiles({name:'small.png',mimeType:'image/png',buffer:PNG.sync.write(picture)})
  await expect.poll(pasted).toEqual(['picture','picture','picture'])
  const frames=()=>page.evaluate(async count=>{
    const slide=(await window.slidesApi.getRenderSlides())[0]
    const factor=1280/slide.widthPx
    return slide.nodes.slice(count).map(({box})=>[box.w,box.h,box.x+box.w/2,box.y+box.h/2].map(value=>Math.round(value*factor*100)/100))
  },count)
  const expectedFrames=[[32,24,640,360],[32,24,640,360],[4,3,640,360]]
  assert.deepEqual(await frames(),expectedFrames,'PowerPoint paste and Insert Pictures use their respective sizes')
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const media=await Promise.all(saved.file(/^ppt\/media\/.*\.png$/).map(part=>part.async('nodebuffer')))
  assert.ok(media.some(bytes=>{
    const image=PNG.sync.read(bytes)
    return image.width===picture.width&&image.height===picture.height&&image.data.equals(picture.data)
  }))
  assert.ok(media.some(bytes=>{
    const image=PNG.sync.read(bytes)
    return image.width===8&&image.height===6&&image.data[0]>245&&image.data[1]<10&&image.data[2]<10
  }))
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
  await openDeck(f,file.fileId,'light')
  await expect.poll(frames).toEqual(expectedFrames)
})

test('PowerPoint menu pastes current text with only the readText clipboard API',{timeout:90000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Plain text clipboard.pptx')
  await openDeck(f,file.fileId,'light')
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})
  await page.bringToFront()
  await page.locator('.thumb').first().click({button:'right'})
  await page.getByText('Copy Slide',{exact:true}).click()
  await expect.poll(()=>page.evaluate(async()=> (await window.slidesApi.clipboardExternal()).kind)).toBe('slide')
  const text='Quarterly update 季度报告'
  const blank=await page.evaluate(async()=>{
    await navigator.clipboard.writeText('   ')
    Object.defineProperty(navigator.clipboard,'read',{value:undefined})
    return window.slidesApi.clipboardExternal()
  })
  assert.deepEqual(blank,{kind:'none'})
  await page.evaluate(text=>navigator.clipboard.writeText(text),text)
  await page.locator('.thumb').first().click({button:'right'})
  await expect(page.getByText('Paste Slide',{exact:true})).toBeDisabled()
  assert.equal(await page.evaluate(()=>window.slidesApi.pasteSlide({afterIndex:0,fitWidthPx:960})),null)
  await page.keyboard.press('Escape')
  const paste=page.getByRole('button',{name:'Paste',exact:true})
  if(!await paste.isVisible())await page.getByRole('button',{name:'Home',exact:true}).click()
  await paste.click()
  const texts=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes
    .map(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text)).join('')))
  await expect.poll(texts).toContain(text)
  await expect(page.locator('.thumb')).toHaveCount(2)
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision).not.toBe(file.revision)
  await openDeck(f,file.fileId,'light')
  await expect.poll(texts).toContain(text)
})

test('PowerPoint menu pastes and saves a bitmap near the 5 MiB limit',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Large clipboard bitmap.pptx')
  await openDeck(f,file.fileId,'light')
  const countPictures=()=>page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0].nodes.filter(node=>node.type==='picture').length)
  const before=await countPictures()
  const width=1344,height=1296
  const bmp=Buffer.alloc(54+width*height*3,192)
  bmp.fill(0,0,54)
  bmp.write('BM')
  bmp.writeUInt32LE(bmp.length,2)
  bmp.writeUInt32LE(54,10)
  bmp.writeUInt32LE(40,14)
  bmp.writeInt32LE(width,18)
  bmp.writeInt32LE(height,22)
  bmp.writeUInt16LE(1,26)
  bmp.writeUInt16LE(24,28)
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:f.origin})
  await page.bringToFront()
  await page.evaluate(async base64=>{
    const image=new Blob([Uint8Array.fromBase64(base64)],{type:'application/octet-stream'})
    await navigator.clipboard.write([new ClipboardItem({
      'web application/octet-stream':image,
      'text/plain':new Blob(['Bitmap caption'],{type:'text/plain'}),
    })])
  },bmp.toString('base64'))
  const paste=page.getByRole('button',{name:'Paste',exact:true})
  if (!await paste.isVisible()) await page.getByRole('button',{name:'Home',exact:true}).click()
  await paste.click()
  await expect.poll(countPictures,{timeout:12000}).toBe(before+1)
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const media=await Promise.all(saved.file(/^ppt\/media\/.*\.bmp$/).map(entry=>entry.async('nodebuffer')))
  assert.ok(media.some(bytes=>bytes.equals(bmp)))
  await openDeck(f,file.fileId,'light')
  await expect.poll(countPictures).toBe(before+1)
})

test('Web PowerPoint saves a website picture pasted from HTML without a bitmap',{timeout:120000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light',showAssistant:false})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Website picture.pptx')
  const url='https://clipboard-images.example/slide-picture.png'
  const html=`<img src="${url}" alt="Website picture">`
  const png=new PNG({width:7,height:5});png.data.fill(208)
  const bytes=PNG.sync.write(png)
  const requests=[]
  await page.route(url,route=>route.fulfill({status:403}))
  await page.route('**/api/v1/ai/media',async route=>{
    requests.push({body:route.request().postDataJSON(),csrf:!!route.request().headers()['x-csrf-token']})
    await route.fulfill({json:{mime:'image/png',base64:bytes.toString('base64')}})
  })
  await openDeck(f,file.fileId,'light')
  const nodes=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes)
  const count=(await nodes()).length
  const pastes=async()=> (await nodes()).slice(count).map(node=>node.type)
  await page.locator('.thumb').first().click()
  await page.evaluate(({html,url})=>{
    const transfer=new DataTransfer()
    transfer.setData('text/html',html)
    transfer.setData('text/plain',url)
    document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))
  },{html,url})
  await expect.poll(pastes,{timeout:12000}).toEqual(['picture'])

  await page.getByRole('button',{name:'Home',exact:true}).click()
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})
  await page.evaluate(({html,url})=>navigator.clipboard.write([new ClipboardItem({
    'text/html':new Blob([html],{type:'text/html'}),
    'text/plain':new Blob([url],{type:'text/plain'}),
  })]),{html,url})
  await page.getByRole('button',{name:'Paste',exact:true}).click()
  await expect.poll(pastes,{timeout:12000}).toEqual(['picture','picture'])

  await page.evaluate(html=>{
    const transfer=new DataTransfer()
    transfer.setData('text/html',`<p>Text with a picture ${html}</p>`)
    transfer.setData('text/plain','Text with a picture')
    document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}))
  },html)
  await expect.poll(pastes,{timeout:12000}).toEqual(['picture','picture','text'])
  assert.deepEqual(requests,Array.from({length:2},()=>({body:{action:'fetch_image',url},csrf:true})))

  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const media=await Promise.all(saved.file(/^ppt\/media\/.*\.png$/).map(part=>part.async('nodebuffer')))
  assert.ok(media.some(image=>image.equals(bytes)))
  assert.doesNotMatch(await saved.file('ppt/slides/slide1.xml').async('string'),/clipboard-images\.example/)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
  await openDeck(f,file.fileId,'light')
  await expect.poll(pastes).toEqual(['picture','picture','text'])
})

test('full slide and handout printing work independently of failed notes reads',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Print layouts.pdf.pptx')
  await openDeck(f,file.fileId,'light')
  await page.evaluate(()=>window.slidesApi.setNotes({slideIndex:1,text:'Second slide notes'}))
  let offline=true, holdNext=false, release, reads=0
  const pending=new Promise(resolve=>{release=resolve})
  await page.route('**/slides/notes',async route=>{
    if(route.request().postDataJSON().index===1){
      reads++
      if(offline)return route.fulfill({status:503,body:''})
      if(holdNext){holdNext=false;await pending}
    }
    return route.continue()
  })
  await page.locator('.ribbon-tab-file').click()
  await page.getByRole('button',{name:/^Print…/}).click()
  const dialog=page.getByRole('dialog',{name:'Print',exact:true}),preview=dialog.frameLocator('iframe')
  await expect(preview.locator('.page img')).toHaveCount(2)
  await expect(dialog.getByRole('textbox',{name:'File name'})).toHaveValue('Print layouts.pdf.pdf')
  assert.equal(reads,0)
  const notes=dialog.getByRole('radio',{name:'Notes Pages',exact:true})
  const handouts=dialog.getByRole('radio',{name:'Handouts (2 per page)',exact:true})
  const print=dialog.getByRole('button',{name:'Print',exact:true})
  await notes.check()
  await expect(dialog.locator('.print-preview-empty')).toContainText('Print failed')
  await expect(print).toBeDisabled()
  const failedReads=reads
  await handouts.check()
  await expect(preview.locator('.page')).toHaveCount(1)
  await expect(preview.locator('.page img')).toHaveCount(2)
  await expect(print).toBeEnabled()
  assert.equal(reads,failedReads)
  offline=false
  holdNext=true
  try{
    await notes.check()
    await expect.poll(()=>holdNext).toBe(false)
    await expect(print).toBeDisabled()
    await handouts.check()
    await expect(print).toBeEnabled()
  }finally{release()}
  await notes.check()
  await expect(preview.locator('.note').nth(1)).toHaveText('Second slide notes')
  await captureSlidePrint(page)
  await handouts.check()
  await print.click()
  await expect.poll(()=>page.evaluate(()=>window.printedSlides?.title)).toBe('Print layouts.pdf')
  assert.doesNotMatch(await page.evaluate(()=>window.printedSlides.html),/Second slide notes/)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('printing from the notes editor includes its draft while the write is pending',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Print draft.pptx')
  await openDeck(f,file.fileId,'light')
  await captureSlidePrint(page)
  let release,started=false
  const hold=new Promise(resolve=>{release=resolve})
  await page.route('**/slides/apply',async route=>{
    if(route.request().postDataJSON().ops.some(op=>op.op==='setNotes')){started=true;await hold}
    await route.continue()
  })
  const field=page.locator('.notes-pane textarea'),draft='Current draft <&> for print'
  try{
    await field.fill(draft)
    await field.press('ControlOrMeta+p')
    const dialog=page.getByRole('dialog',{name:'Print',exact:true})
    await expect(dialog).toBeVisible()
    await expect.poll(()=>started).toBe(true)
    await dialog.getByRole('radio',{name:'Current slide',exact:true}).check()
    await dialog.getByRole('radio',{name:'Notes Pages',exact:true}).check()
    await expect(dialog.frameLocator('iframe').locator('.note')).toHaveText(draft)
    await dialog.getByRole('button',{name:'Print',exact:true}).click()
    await expect.poll(()=>page.evaluate(()=>{
      const html=window.printedSlides?.html
      return html&&new DOMParser().parseFromString(html,'text/html').querySelector('.note')?.textContent
    })).toBe(draft)
  }finally{release()}
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.getNotes(0))).toBe(draft)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('PPTX prints named PDF notes for a selected hidden slide',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  const archive=await JSZip.loadAsync(await readFile(deckFixture))
  const slide='ppt/slides/slide2.xml'
  archive.file(slide,(await archive.file(slide).async('string')).replace(/<p:sld(?=\s)/,'<p:sld show="0"'))
  const source=await archive.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,source,'Review deck.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  await page.evaluate(async()=>{
    await window.slidesApi.setNotes({slideIndex:0,text:'Excluded notes'})
    await window.slidesApi.setNotes({slideIndex:1,text:'Review comments for the hidden slide'})
    const append=document.body.append
    document.body.append=function(...children){
      for(const frame of children){
        if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
        frame.addEventListener('load',()=>{
          const target=frame.contentWindow
          target.print=()=>{window.printedNotes={title:target.document.title,html:target.document.documentElement.outerHTML}}
        },{capture:true,once:true})
      }
      return append.apply(this,children)
    }
  })
  await page.locator('.ribbon-tab-file').click()
  await page.getByRole('button',{name:/^Print…/}).click()
  const dialog=page.getByRole('dialog',{name:'Print',exact:true})
  await dialog.getByRole('radio',{name:'Notes Pages',exact:true}).check()
  await dialog.getByRole('radio',{name:'Landscape',exact:true}).check()
  await dialog.getByRole('radio',{name:'Custom range',exact:true}).check()
  await dialog.getByPlaceholder('e.g. 1,3,5-8').fill('２－２')
  const exportPdf=dialog.getByRole('button',{name:'Export as PDF…',exact:true})
  const name=dialog.getByRole('textbox',{name:'File name',exact:true})
  await expect(name).toHaveValue('Review deck.pdf')
  await expect(exportPdf).toBeDisabled()
  await dialog.getByRole('checkbox',{name:'Print hidden slides',exact:true}).check()
  await name.fill('   ')
  await expect(exportPdf).toBeDisabled()
  await expect(dialog.getByRole('button',{name:'Print',exact:true})).toBeEnabled()
  await name.fill('Board review notes.pdf')
  await exportPdf.click()
  await expect.poll(()=>page.evaluate(()=>window.printedNotes?.title)).toBe('Board review notes')
  const printed=await page.evaluate(()=>window.printedNotes)
  const pdfPage=await page.context().newPage()
  try{
    await pdfPage.setContent(printed.html)
    const bytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
    const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task=getDocument({data:Uint8Array.from(bytes)})
    try{
      const pdf=await task.promise
      assert.equal(pdf.numPages,1)
      const first=await pdf.getPage(1)
      assert.ok(Math.abs(first.view[2]-842)<2)
      assert.equal((await pdf.getMetadata()).info.Title,'Board review notes')
      assert.ok(Math.abs(first.view[3]-595)<2)
      const text=(await first.getTextContent()).items.map(item=>item.str??'').join(' ')
      assert.match(text,/Review comments for the hidden slide/)
      assert.doesNotMatch(text,/Excluded notes/)
    }finally{await task.destroy()}
  }finally{await pdfPage.close()}
  await expect(dialog).toBeHidden()
  await page.locator('.ribbon-tab-file').click()
  await page.getByRole('button',{name:/^Print…/}).click()
  await name.fill('Custom name for export only')
  await dialog.getByRole('button',{name:'Print',exact:true}).click()
  await expect.poll(()=>page.evaluate(()=>window.printedNotes?.title)).toBe('Review deck')
  await expect(dialog).toBeHidden()
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

async function captureSlidePrint(page,{damageFirstImage=false}={}){
  await page.evaluate(damageFirstImage=>{
    const append=document.body.append
    document.body.append=function(...children){
      for(const frame of children){
        if(!(frame instanceof HTMLIFrameElement)||!frame.sandbox.contains('allow-modals'))continue
        if(damageFirstImage){
          const doc=new DOMParser().parseFromString(frame.srcdoc,'text/html')
          const image=doc.querySelector('svg image, img')
          if(!image)throw Error('Expected an embedded image in the print document')
          image.setAttribute(image.localName==='image'?'href':'src','data:image/png;base64,AA==')
          frame.srcdoc='<!doctype html>'+doc.documentElement.outerHTML
          damageFirstImage=false
        }
        frame.addEventListener('load',()=>{
          const target=frame.contentWindow
          const print=target.print.bind(target)
          target.print=()=>{
            window.printedSlides={title:target.document.title,html:frame.srcdoc,sandbox:frame.getAttribute('sandbox')}
            print()
          }
        },{capture:true,once:true})
      }
      return append.apply(this,children)
    }
  },damageFirstImage)
}

test('PowerPoint PDF links follow a rotated shape and its text to the visible destination page',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const deck=await JSZip.loadAsync(await readFile(deckFixture))
  const first='ppt/slides/slide1.xml', second='ppt/slides/slide2.xml'
  const rels='ppt/slides/_rels/slide1.xml.rels'
  const relType='http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
  const url='https://example.com/review', label='Open appendix'
  const replace=async(path,from,to)=>deck.file(path,(await deck.file(path).async('string')).replace(from,to))
  deck.file('ppt/slides/slide3.xml',(await deck.file(second).async('string')).replace('Acceptance title','Visible appendix'))
  deck.file('ppt/slides/_rels/slide3.xml.rels',await deck.file(rels).async('string'))
  await replace(second,/<p:sld(?=\s)/,'<p:sld show="0"')
  await replace('ppt/presentation.xml','</p:sldIdLst>','<p:sldId id="258" r:id="rId4"/></p:sldIdLst>')
  await replace('ppt/_rels/presentation.xml.rels','</Relationships>',`<Relationship Id="rId4" Type="${relType}slide" Target="slides/slide3.xml"/></Relationships>`)
  await replace('[Content_Types].xml','</Types>','<Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>')
  await replace(first,'<p:cNvPr id="3" name="Shape 3">','<p:cNvPr id="3" name="Shape 3"><a:hlinkClick r:id="rId20"/>')
  await replace(first,'<a:xfrm><a:off x="838200" y="2286000"/>','<a:xfrm rot="5400000" flipH="1"><a:off x="838200" y="2286000"/>')
  await replace(first,'<a:rPr/><a:t></a:t>',`<a:rPr><a:hlinkClick r:id="rId21" action="ppaction://hlinksldjump"/></a:rPr><a:t>${label}</a:t>`)
  await replace(rels,'</Relationships>',`<Relationship Id="rId20" Type="${relType}hyperlink" Target="${url}" TargetMode="External"/><Relationship Id="rId21" Type="${relType}slide" Target="slide3.xml"/></Relationships>`)
  const original=await deck.generateAsync({type:'nodebuffer'})
  const title='a'.repeat(182)+' & 附录📈.pdf'
  const {file}=await importFile(f,f.alice.token,original,title+'.pptx')
  await openDeck(f,file.fileId,'light',3)
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  async function verify(bytes){
    const task=getDocument({data:Uint8Array.from(bytes)})
    try{
      const pdf=await task.promise
      assert.equal(pdf.numPages,2)
      const first=await pdf.getPage(1)
      const items=(await first.getTextContent()).items
      assert.equal((await pdf.getMetadata()).info.Title,title)
      const text=items.find(item=>item.str===label)
      assert.ok(text,'linked text must be selectable')
      const links=await first.getAnnotations()
      const shape=links.find(link=>link.url===url), runs=links.filter(link=>link.dest)
      assert.ok(shape&&runs.length,'both shape and text links must survive')
      // Authored 3 x 2 inch rectangle, rotated clockwise 90 degrees about its center.
      const expected=[102,180,246,396]
      assert.ok(shape.rect.every((v,i)=>Math.abs(v-expected[i])<2),'shape annotation: '+shape.rect)
      for(const run of runs){
        const dest=typeof run.dest==='string'?await pdf.getDestination(run.dest):run.dest
        assert.equal(await pdf.getPageIndex(dest[0]),1)
      }
      // The layout can split one hyperlink into word rectangles. Test ink in both words.
      const [,b,c,,x,y]=text.transform
      for(const fraction of [0.15,0.75]){
        const inkX=x+c/3, inkY=y+Math.sign(b)*text.width*fraction
        assert.ok(runs.some(({rect:[x0,y0,x1,y1]})=>inkX>=x0-1&&inkX<=x1+1&&inkY>=y0-1&&inkY<=y1+1),
          'linked text at '+[inkX,inkY]+' outside '+JSON.stringify(runs.map(item=>item.rect)))
      }
      assert.ok((await (await pdf.getPage(2)).getTextContent()).items.some(item=>item.str==='Visible appendix'))
    }finally{await task.destroy()}
  }
  async function expectRetriedRead(endpoint, action){
    // Removing the last route while Chromium starts the immediate retry can
    // strand that request. Keep interception active until the export settles.
    const path='/slides/'+endpoint
    let interruptedRead
    const interruptOnce=route=>{
      if(interruptedRead!==undefined)return route.continue()
      interruptedRead=route.request().postData()
      return route.fulfill({status:503,body:''})
    }
    await page.route('**'+path,interruptOnce)
    try{
      const [retry]=await Promise.all([
        page.waitForResponse(response=>response.url().endsWith(path)&&response.status()===200&&response.request().postData()===interruptedRead),
        action(),
      ])
      assert.ok(interruptedRead,'expected to interrupt a hyperlink read')
      assert.equal(await retry.finished(),null)
    }finally{
      await page.unroute('**'+path,interruptOnce)
    }
  }
  async function downloadAndVerify(){
    await page.locator('.ribbon-tab-file').click()
    let download
    const receivePdf=file=>{download=file}
    page.on('download',receivePdf)
    try{
      await page.getByRole('button',{name:'Export as PDF…',exact:true}).click()
      // The editor clears its status after four seconds, before a download timeout.
      const status=page.locator('.status-msg')
      await expect.poll(async()=>{
        if(download)return 'downloaded'
        const message=(await status.allTextContents()).join(' ')
        if(message.includes('PDF export failed'))throw new Error(message)
        return message||'Waiting for PDF download'
      },{timeout:30000}).toBe('downloaded')
    }finally{
      page.off('download',receivePdf)
    }
    assert.equal(download.suggestedFilename(),title+'.pdf')
    await verify(await readFile(await download.path()))
  }
  await expect(page.locator('.thumb')).toHaveCount(3)
  await downloadAndVerify()
  await expectRetriedRead('links',downloadAndVerify)
  await captureSlidePrint(page)
  const failedDownloads=[]
  const trackDownload=file=>failedDownloads.push(file)
  page.on('download',trackDownload)
  const blocked=route=>route.fulfill({status:503,body:''})
  await page.route('**/slides/run-links',blocked)
  for(const [menu,message] of [['Export as PDF…','PDF export failed'],['Save as searchable PDF…','Print failed']]){
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name:menu,exact:true}).click()
    await expect(page.locator('.status-msg')).toContainText(message)
    await expect(page.locator('.status-msg')).toContainText('Could not read slide hyperlinks')
  }
  assert.deepEqual(failedDownloads,[])
  assert.equal(await page.evaluate(()=>window.printedSlides),undefined)
  await page.unroute('**/slides/run-links',blocked)
  page.off('download',trackDownload)
  await expectRetriedRead('run-links',async()=>{
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name:'Save as searchable PDF…',exact:true}).click()
    await expect.poll(()=>page.evaluate(()=>window.printedSlides?.title),{timeout:25000}).toBe(title)
  })
  const preview=await page.context().newPage()
  try{
    await preview.setContent(await page.evaluate(()=>window.printedSlides.html))
    await verify(await preview.pdf({preferCSSPageSize:true,printBackground:true}))
  }finally{await preview.close()}
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('starting a slide show retains rejected title edits and presents the retry',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Start show.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  const [firstSlide]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  const title=firstSlide.nodes.find(node=>node.text?.lines.some(line=>line.runs.some(run=>run.text.includes('Acceptance'))))
  const canvas=await page.locator('.stage-rel').boundingBox()
  const editTitle=()=>page.mouse.dblclick(canvas.x+canvas.width*(title.box.x+title.box.w/2)/firstSlide.widthPx,
    canvas.y+canvas.height*(title.box.y+title.box.h/2)/firstSlide.heightPx)
  await editTitle()
  const draft=page.locator('.slide-text-editor')
  await draft.fill('Presentation draft')
  await page.route('**/slides/apply',route=>route.fulfill({status:503,body:''}))
  const rejected=page.waitForResponse(response=>response.url().endsWith('/slides/apply')&&response.status()===503)
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await rejected
  await expect(draft).toHaveText('Presentation draft')
  await expect(page.locator('.ss-frame')).toHaveCount(0)
  await page.unroute('**/slides/apply')
  await draft.press('F5')
  await expect(page.locator('.ss-frame')).toBeVisible()
  const [shown]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  assert.ok(shown.nodes.some(node=>node.text?.lines.flatMap(line=>line.runs).map(run=>run.text).join('')==='Presentation draft'))
  await page.keyboard.press('Escape')
  await expect(page.locator('.ss-frame')).toHaveCount(0)
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.ok((await saved.file('ppt/slides/slide1.xml').async('string')).includes('Presentation draft'))
})

test('entering master view preserves the current slide text draft',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Enter master.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'View',exact:true}).click()
  const [firstSlide]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  const title=firstSlide.nodes.find(node=>node.text?.lines.some(line=>line.runs.some(run=>run.text.includes('Acceptance'))))
  const canvas=await page.locator('.stage-rel').boundingBox()
  const editTitle=()=>page.mouse.dblclick(canvas.x+canvas.width*(title.box.x+title.box.w/2)/firstSlide.widthPx,
    canvas.y+canvas.height*(title.box.y+title.box.h/2)/firstSlide.heightPx)
  await editTitle()
  const draft=page.locator('.slide-text-editor')
  await draft.fill('Ordinary slide draft')
  await page.route('**/slides/apply',route=>route.fulfill({status:503,body:''}))
  const rejected=page.waitForResponse(response=>response.url().endsWith('/slides/apply')&&response.status()===503)
  await page.getByRole('button',{name:'Slide Master',exact:true}).click()
  await rejected
  await expect(draft).toHaveText('Ordinary slide draft')
  await expect(page.locator('.master-view')).toHaveCount(0)
  await page.unroute('**/slides/apply')
  let resumeOpen,reading=false
  const waitForTitle=new Promise(resolve=>{resumeOpen=resolve})
  await page.route('**/slides/master-parts',async route=>{
    const response=await route.fetch()
    reading=true
    await waitForTitle
    await route.fulfill({response})
  },{times:1})
  t.after(()=>resumeOpen())
  await page.getByRole('button',{name:'Slide Master',exact:true}).click()
  await expect.poll(()=>reading).toBe(true)
  await editTitle()
  await expect(draft).toHaveText('Ordinary slide draft')
  await draft.press('Control+End')
  await page.keyboard.insertText(' continued')
  const opened=page.waitForResponse(response=>response.url().endsWith('/slides/master-parts'))
  resumeOpen()
  await opened
  await expect(draft).toHaveText('Ordinary slide draft continued')
  await page.getByRole('button',{name:'Slide Master',exact:true}).click()
  const master=page.locator('.master-view')
  await master.getByRole('button',{name:'Close Master View'}).click()
  await expect(master).toHaveCount(0)
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const savedTitle=await saved.file('ppt/slides/slide1.xml').async('string')
  assert.ok(savedTitle.replace(/<[^>]*>/g,'').includes('Ordinary slide draft continued'))
})

test('master view saves edits to the last selected thumbnail during a pending layout read',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Master selection.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'View',exact:true}).click()
  await page.getByRole('button',{name:'Slide Master',exact:true}).click()
  const view=page.locator('.master-view'),thumbs=view.locator('.master-thumb')
  await expect(thumbs.first()).toHaveClass(/active/)
  let release,pending=false
  const hold=new Promise(resolve=>{release=resolve})
  await page.route('**/slides/master-parts',async route=>{
    const response=await route.fetch()
    pending=true
    await hold
    await route.fulfill({response})
  },{times:1})
  t.after(()=>release())
  await thumbs.nth(1).click()
  await expect.poll(()=>pending).toBe(true)
  await thumbs.first().click()
  const received=page.waitForResponse(response=>response.url().endsWith('/slides/master-parts'))
  release()
  await received
  await expect(view.locator('.master-tools')).not.toHaveAttribute('inert','')
  await expect(thumbs.first()).toHaveClass(/active/)
  await view.getByRole('button',{name:'Text Box',exact:true}).click()
  const stage=await view.locator('.stage-rel').boundingBox()
  await page.mouse.move(stage.x+35,stage.y+48)
  await page.mouse.down()
  await page.mouse.move(stage.x+410,stage.y+105,{steps:6})
  await page.mouse.up()
  const editor=view.locator('.slide-text-editor')
  await editor.fill('Master selection proof')
  await page.route('**/slides/master-edit',route=>route.fulfill({status:503,body:''}))
  const failed=page.waitForResponse(response=>response.url().endsWith('/slides/master-edit')&&response.status()===503)
  await view.getByRole('button',{name:'Close Master View'}).click()
  await failed
  await expect(editor).toHaveText('Master selection proof')
  await page.unroute('**/slides/master-edit')
  const deckRead=response=>response.url().endsWith('/slides/slides')
  await page.route('**/slides/slides',route=>route.fulfill({status:503,body:''}),{times:1})
  const interrupted=page.waitForResponse(response=>deckRead(response)&&response.status()===503)
  await view.getByRole('button',{name:'Close Master View'}).click()
  await interrupted
  await expect(view.locator('.master-tools')).not.toHaveAttribute('inert','')
  const [refreshed]=await Promise.all([
    page.waitForResponse(response=>deckRead(response)&&response.status()===200,{timeout:8000}),
    view.getByRole('button',{name:'Close Master View'}).click(),
  ])
  const {slides}=await refreshed.json()
  assert.equal(slides.length,2)
  for(const slide of slides){
    const inherited=slide.nodes.filter(node=>node.decoration&&node.text)
    assert.ok(inherited.some(node=>node.text.lines.flatMap(line=>line.runs).map(run=>run.text).join('')==='Master selection proof'))
  }
  await expect(view).toHaveCount(0)
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.match(await saved.file('ppt/slideMasters/slideMaster1.xml').async('string'),/Master selection proof/)
  assert.doesNotMatch(await saved.file('ppt/slideLayouts/slideLayout1.xml').async('string'),/Master selection proof/)
})

test('typing in a text box while its F2 commit is pending survives save',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Pending text.pptx')
  await openDeck(f,file.fileId,'light')
  const [slide]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  const {box}=slide.nodes.find(node=>node.text?.lines.some(line=>line.runs.some(run=>run.text.includes('Acceptance'))))
  const stage=await page.locator('.stage-rel').boundingBox()
  await page.mouse.dblclick(stage.x+stage.width*(box.x+box.w/2)/slide.widthPx,
    stage.y+stage.height*(box.y+box.h/2)/slide.heightPx)
  const editor=page.locator('.slide-text-editor')
  await expect(editor).toBeFocused()
  await editor.press('Control+End')
  await page.keyboard.insertText(' first')
  let release,pending=false
  const hold=new Promise(resolve=>{release=resolve})
  await page.route('**/slides/slide',async route=>{
    const response=await route.fetch()
    pending=true
    await hold
    await route.fulfill({response})
  },{times:1})
  t.after(()=>release())
  await editor.press('F2')
  await expect.poll(()=>pending).toBe(true)
  await page.keyboard.insertText(' second')
  await expect(editor).toContainText(' first second')
  const received=page.waitForResponse(response=>response.url().endsWith('/slides/slide'))
  release()
  await received
  await editor.press('End',{timeout:5000})
  await page.keyboard.insertText(' third')
  await expect(editor).toContainText(' first second third')
  await page.locator('.notes-pane textarea').click()
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const xml=await saved.file('ppt/slides/slide1.xml').async('string')
  assert.ok(xml.replace(/<[^>]*>/g,'').includes(' first second third'))
})

test('Tab from a modified final table cell respects a subsequent text box selection',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS(),slide=deck.addSlide()
  slide.addTable([['Final cell']],{x:1,y:1,w:3,h:1})
  slide.addText('Next draft',{x:5,y:1,w:3,h:1})
  const {file}=await importFile(f,f.alice.token,await deck.write({outputType:'nodebuffer'}),'Table navigation.pptx')
  await openDeck(f,file.fileId,'light',1)
  const stage=await page.locator('.stage-rel').boundingBox()
  const [layout]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  const enter=box=>page.mouse.dblclick(stage.x+stage.width*(box.x+box.w/2)/layout.widthPx,
    stage.y+stage.height*(box.y+box.h/2)/layout.heightPx)
  await enter(layout.nodes.find(node=>node.type==='table').box)
  let cellWrites=0
  page.on('request',request=>{
    if(request.url().endsWith('/slides/apply') && request.postDataJSON()?.ops?.some(op=>op.op==='setTableCell'))cellWrites++
  })
  const editor=page.locator('.slide-text-editor')
  await expect(editor).toHaveText('Final cell')
  await editor.press('Control+End')
  await page.keyboard.insertText(' A')
  let release
  const hold=new Promise(resolve=>{release=resolve})
  let pending=false
  await page.route('**/slides/slide',async route=>{
    const response=await route.fetch()
    pending=true
    await hold
    await route.fulfill({response})
  },{times:1})
  t.after(()=>release())
  await editor.press('Tab')
  await expect.poll(()=>pending).toBe(true)
  await enter(layout.nodes.find(node=>node.text).box)
  await expect(editor).toHaveText('Next draft')
  await editor.press('Control+End')
  await page.keyboard.insertText(' B')
  const received=page.waitForResponse(response=>response.url().endsWith('/slides/slide'))
  release()
  await received
  await page.locator('.notes-pane textarea').click()
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const xml=await saved.file('ppt/slides/slide1.xml').async('string')
  assert.equal(cellWrites,1)
  assert.equal(Array.from(xml.matchAll(/<a:tr\b/g)).length,1)
  assert.ok(xml.replace(/<[^>]*>/g,'').includes('Final cell A'))
  assert.ok(xml.replace(/<[^>]*>/g,'').includes('Next draft B'))
})

test('PowerPoint PDF links cover text rotated within a vertical text frame',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS(),slide=deck.addSlide()
  const labels=['Clockwise','Counterclockwise']
  for(const [i,label] of labels.entries()){
    slide.addText([{text:label,options:{hyperlink:{url:'https://example.com/'+label}}}],
      {x:1+i*4,y:1,w:2,h:4,vert:i?'vert270':'vert',fontSize:20,fontFace:'Arial'})
  }
  const {file}=await importFile(f,f.alice.token,await deck.write({outputType:'nodebuffer'}),'Vertical links.pptx')
  await openDeck(f,file.fileId,'light',1)
  const stage=await page.locator('.stage-rel').boundingBox()
  const [layout]=await page.evaluate(()=>window.slidesApi.getRenderSlides())
  const editor=page.locator('.slide-text-editor')
  let release
  const hold=new Promise(resolve=>{release=resolve})
  let firstReceipt
  await page.route('**/slides/slide',async route=>{
    const response=await route.fetch()
    firstReceipt=response.status()
    await hold
    await route.fulfill({response})
  },{times:1})
  t.after(()=>release())
  for(const [i,label] of labels.entries()){
    const {box}=layout.nodes.find(node=>node.text?.lines.some(line=>line.runs.some(run=>run.text===label)))
    await page.mouse.dblclick(stage.x+stage.width*(box.x+box.w/2)/layout.widthPx,
      stage.y+stage.height*(box.y+box.h/2)/layout.heightPx)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveCSS('writing-mode',i?'sideways-lr':'vertical-rl')
    await editor.press('Control+End')
    await page.keyboard.insertText('X')
    await expect(editor).toHaveText(label+'X')
    if(i===1){
      const received=page.waitForResponse(response=>response.url().endsWith('/slides/slide'))
      release()
      await received
      await expect(editor).toBeFocused()
      await page.keyboard.insertText('Y')
      await expect(editor).toHaveText(label+'XY')
    }
    await page.locator('.notes-pane textarea').click()
    if(i===0)await expect.poll(()=>firstReceipt).toBe(200)
  }
  await page.keyboard.press('Control+s')
  const revision=async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision,{timeout:20000}).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const savedSlide=await saved.file('ppt/slides/slide1.xml').async('string')
  const edited=['ClockwiseX','CounterclockwiseXY']
  const shapeTexts=Array.from(savedSlide.matchAll(/<p:sp>[^]*?<\/p:sp>/g),([shape])=>
    Array.from(shape.matchAll(/<a:t>([^<]*)<\/a:t>/g),match=>match[1]).join(''))
  assert.deepEqual(shapeTexts,edited)
  await page.reload()
  await expect(page.locator('.app-main')).toBeVisible({timeout:45000})
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export as PDF…',exact:true}).click()])
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:Uint8Array.from(await readFile(await download.path()))})
  try{
    const first=await (await task.promise).getPage(1)
    const links=await first.getAnnotations(),{items}=await first.getTextContent()
    assert.equal(items.map(item=>item.str).join('').replaceAll(' ',''),edited.join(''))
    for(const label of labels){
      const text=items.find(item=>item.str?.startsWith(label))
      assert.ok(text,JSON.stringify(items.map(item=>item.str)))
      const [,b,c,,x,y]=text.transform
      assert.ok(Math.abs(b)>1 && Math.abs(c)>1,label+' must be vertical')
      const inkX=x+c/3
      for(const fraction of [0.15,0.85]){
        const inkY=y+Math.sign(b)*text.width*fraction
        assert.ok(links.some(({url,rect:[left,bottom,right,top]})=>url==='https://example.com/'+label &&
          inkX>=left-1 && inkX<=right+1 && inkY>=bottom-1 && inkY<=top+1),label+' hyperlink misses the text')
      }
    }
  }finally{await task.destroy()}
})

test('PPTX downloads a PDF and pastes system clipboard text in the Web editor',{timeout:120000},async t=>{
  const f=await fixture(t),{page,origin}=f
  const archive=await JSZip.loadAsync(await readFile(deckFixture))
  const link='https://例子.example/报价?q=季度#页'
  const first='ppt/slides/slide1.xml',rels='ppt/slides/_rels/slide1.xml.rels'
  const styles=[
    {text:'SerifProof',family:'Times New Roman',attrs:'b="1" i="1"',face:'LiberationSerif-BoldItalic'},
    {text:'CodeWidth',family:'Courier New',attrs:'i="1"',face:'LiberationMono-Italic'},
    {text:'SansWeight',family:'Arial',attrs:'b="1"',face:'LiberationSans-Bold'},
  ]
  const paragraphs=styles.map(({text,family,attrs})=>
    `<a:p><a:r><a:rPr sz="1400" ${attrs}><a:latin typeface="${family}"/></a:rPr><a:t>${text}</a:t></a:r></a:p>`).join('')
  archive.file(first,(await archive.file(first).async('string')).replace('<p:cNvPr id="3" name="Shape 3">',
    '<p:cNvPr id="3" name="Shape 3"><a:hlinkClick r:id="rId99"/>').replace('<a:p><a:r><a:rPr/><a:t></a:t></a:r></a:p>',paragraphs))
  archive.file(rels,(await archive.file(rels).async('string')).replace('</Relationships>',
    `<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${link}" TargetMode="External"/></Relationships>`))
  const second='ppt/slides/slide2.xml'
  archive.file(second,(await archive.file(second).async('string')).replace(/<p:sld(?=\s)/,'<p:sld show="0"'))
  const initial=(await importFile(f,f.alice.token,await archive.generateAsync({type:'nodebuffer'}),'Web export.pptx')).file
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,initial.fileId,'light')
  await page.locator('.ribbon-tab-file').click()
  const [file]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click(),
  ])
  assert.equal(file.suggestedFilename(),'Web export.pdf')
  const {PDFDict,PDFDocument,PDFHexString,PDFName}=await import('pdf-lib')
  const downloaded=await readFile(await file.path())
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  async function styledRuns(pdfPage){
    await pdfPage.getOperatorList()
    const {items}=await pdfPage.getTextContent()
    return styles.map(({text})=>{
      const item=items.find(item=>item.str===text)
      assert.ok(item,text+' should be selectable')
      return {name:pdfPage.commonObjs.get(item.fontName).name,width:item.width,origin:item.transform.slice(4)}
    })
  }
  const direct=getDocument({data:new Uint8Array(downloaded),fontExtraProperties:true})
  let directStyles
  let directTitle
  try {
    const page=await (await direct.promise).getPage(1)
    directStyles=await styledRuns(page)
    directTitle=(await page.getTextContent()).items.find(item=>item.str==='Acceptance title')
    assert.ok(directTitle,'direct PDF must contain selectable title text')
  } finally { await direct.destroy() }
  const pdf=await PDFDocument.load(downloaded)
  assert.equal(pdf.getPageCount(),1)
  assert.deepEqual(pdf.getPage(0).getSize(),{width:13.333*72,height:7.5*72})
  const links=pdf.getPage(0).node.Annots()
  assert.equal(links?.size(),1)
  const action=links.lookup(0,PDFDict).lookup(PDFName.of('A'),PDFDict)
  assert.equal(action.lookup(PDFName.of('URI'),PDFHexString).decodeText(),new URL(link).href)
  assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
  await captureSlidePrint(page)
  await page.locator('.ribbon-tab-file').click()
  const searchablePdf=page.getByRole('button',{name:'Save as searchable PDF…',exact:true})
  await expect(searchablePdf).toBeEnabled()
  await searchablePdf.click()
  await expect.poll(()=>page.evaluate(()=>window.printedSlides?.title),{timeout:25000}).toBe('Web export')
  const printed=await page.evaluate(()=>window.printedSlides)
  assert.equal(printed.sandbox,'allow-same-origin allow-modals')
  const pdfPage=await page.context().newPage()
  try{
    await pdfPage.setContent(printed.html)
    const bytes=await pdfPage.pdf({preferCSSPageSize:true,printBackground:true})
    const task=getDocument({data:Uint8Array.from(bytes),fontExtraProperties:true})
    try{
      const vector=await task.promise
      assert.equal(vector.numPages,1)
      const first=await vector.getPage(1)
      assert.ok(Math.abs(first.view[2]-13.333*72)<2)
      assert.ok(Math.abs(first.view[3]-7.5*72)<2)
      const printedStyles=await styledRuns(first)
      for(const [i,{text,face}] of styles.entries()){
        const actual=directStyles[i],reference=printedStyles[i]
        assert.ok(actual.name.endsWith(face),text+' embedded as '+actual.name+' (print: '+reference.name+')')
        assert.ok(Math.abs(actual.width-reference.width)<2,text+' widths: '+[actual.width,reference.width])
        assert.ok(actual.origin.every((n,axis)=>Math.abs(n-reference.origin[axis])<2),text+' origins: '+[actual.origin,reference.origin])
      }
      const printedTitle=(await first.getTextContent()).items.find(item=>item.str==='Acceptance title')
      assert.ok(printedTitle)
      assert.ok(Math.abs(directTitle.width-printedTitle.width)<2,'title widths: '+[directTitle.width,printedTitle.width])
      for(const axis of [4,5]) assert.ok(Math.abs(directTitle.transform[axis]-printedTitle.transform[axis])<2,
        'title origins: '+[directTitle.transform,printedTitle.transform])
      assert.ok((await first.getAnnotations()).some(item=>item.url===new URL(link).href))
    }finally{await task.destroy()}
  }finally{await pdfPage.close()}
  assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})
  await page.locator('.thumb').first().click({button:'right'})
  await page.getByText('Copy Slide',{exact:true}).click()
  await expect(page.locator('.status-msg')).toContainText('Slide copied')
  await expect.poll(()=>page.evaluate(async()=> (await window.slidesApi.clipboardExternal()).kind)).toBe('slide')
  const marker='BrowserClipboardRoundTrip'
  await page.evaluate(text=>navigator.clipboard.writeText(text),marker)
  await page.locator('.thumb').first().click()
  await page.keyboard.press('Control+v')
  await expect.poll(()=>page.evaluate(async text=>{
    const [first]=await window.slidesApi.getRenderSlides()
    return first.nodes.some(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text)).join('')===text)
  },marker)).toBe(true)
  await page.locator('.ribbon-tab-file').click()
  const [draftFile]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click(),
  ])
  const draftPdf=getDocument({data:new Uint8Array(await readFile(await draftFile.path()))})
  try {
    const first=await (await draftPdf.promise).getPage(1)
    assert.ok((await first.getTextContent()).items.map(item=>item.str).join('').includes(marker))
  } finally { await draftPdf.destroy() }
  assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)
  await page.getByRole('button',{name:'Insert',exact:true}).click()
  await expect(page.getByRole('button',{name:'Audio',exact:true})).toBeEnabled()
})

test('PowerPoint direct PDF preserves rotated Chinese text and vector shapes when fonts are missing', {timeout:90000}, async t=>{
  const f=await fixture(t), {page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const zip=await JSZip.loadAsync(await readFile(deckFixture))
  const part='ppt/slides/slide1.xml'
  const marker='季度报告'
  zip.file(part,(await zip.file(part).async('string'))
    .replace('Acceptance title',marker)
    .replace('<a:t></a:t>','<a:t>Same-page label</a:t>')
    .replace('<a:xfrm><a:off x="838200" y="914400"/>','<a:xfrm rot="1800000"><a:off x="5200000" y="3657600"/>'))
  const secondPart='ppt/slides/slide2.xml'
  const secondXml=(await zip.file(secondPart).async('string')).replace('<a:t></a:t></a:r>',
    '<a:t>Shadow label 👩‍⚕️</a:t></a:r></a:p><a:p><a:pPr rtl="1"/><a:r><a:rPr lang="he-IL"/><a:t>שלום</a:t></a:r>')
  const shapeStart=secondXml.indexOf('name="Shape 3"')
  assert.ok(shapeStart>0)
  const shadow='<a:effectLst><a:outerShdw blurRad="50800" dist="63500" dir="2700000"><a:srgbClr val="000000"/></a:outerShdw><a:reflection blurRad="6350" stA="52000" endA="300" endPos="35000" dist="50800" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/></a:effectLst>'
  zip.file(secondPart,secondXml.slice(0,shapeStart)+secondXml.slice(shapeStart).replace('</p:spPr>',shadow+'</p:spPr>'))
  const original=await zip.generateAsync({type:'nodebuffer'})
  const {file}=await importFile(f,f.alice.token,original,'报告.pptx')
  await openDeck(f,file.fileId,'light')
  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click(),
  ])
  assert.equal(download.suggestedFilename(),'报告.pdf')
  const {getDocument,OPS}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task=getDocument({data:new Uint8Array(await readFile(await download.path()))})
  let nativeTitle
  try {
    const pdf=await task.promise
    assert.equal(pdf.numPages,2)
    const first=await pdf.getPage(1)
    const content=await first.getTextContent()
    const run=content.items.find(item=>item.str.includes(marker[0]))
    assert.ok(run,JSON.stringify(content.items.map(item=>item.str)))
    nativeTitle=run
    assert.match(content.items.map(item=>item.str).join(''),new RegExp(marker))
    const angle=Math.atan2(run.transform[1],run.transform[0])*180/Math.PI
    assert.ok(Math.abs(angle+30)<0.1,'text rotation in degrees: '+angle)
    const operators=await first.getOperatorList()
    assert.ok(operators.fnArray.includes(OPS.constructPath))
    assert.ok(!operators.fnArray.includes(OPS.paintImageXObject),'text and rectangle should both stay vector')
    const second=await pdf.getPage(2)
    assert.match((await second.getTextContent()).items.map(item=>item.str).join(''),/Acceptance title/)
    assert.ok((await second.getOperatorList()).fnArray.includes(OPS.paintImageXObject),'shadowed shape must retain its canvas appearance')
  } finally { await task.destroy() }
  let blockedFonts=0
  await page.route('**/*NotoSansCJKsc-Regular-subset*',route=>{blockedFonts++;return route.abort()})
  await page.locator('.ribbon-tab-file').click()
  const [fallback]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:'Export as PDF…',exact:true}).click(),
  ])
  assert.ok(blockedFonts>0)
  const fallbackBytes=await readFile(await fallback.path())
  const retry=getDocument({data:new Uint8Array(fallbackBytes)})
  try {
    const pdf=await retry.promise
    assert.equal(pdf.numPages,2)
    const first=await pdf.getPage(1)
    const fallbackContent=await first.getTextContent()
    const logicalText=fallbackContent.items.map(item=>item.str).join('')
    assert.match(logicalText,/Same-page label/,'other objects must retain their original text')
    assert.ok(logicalText.includes(marker),'the rasterized object must retain its searchable Chinese text')
    const fallbackRun=fallbackContent.items.find(item=>item.str.includes(marker[0]))
    assert.equal(fallbackRun.str,nativeTitle.str)
    for (const axis of [4,5]) assert.ok(Math.abs(fallbackRun.transform[axis]-nativeTitle.transform[axis])<1)
    assert.ok(Math.abs(fallbackRun.width-nativeTitle.width)<1)
    const angle=Math.atan2(fallbackRun.transform[1],fallbackRun.transform[0])*180/Math.PI
    assert.ok(Math.abs(angle+30)<0.1,'fallback text rotation in degrees: '+angle)
    const operators=await first.getOperatorList()
    assert.ok(operators.fnArray.includes(OPS.paintImageXObject))
    assert.ok(operators.fnArray.includes(OPS.constructPath))
    const second=await pdf.getPage(2)
    const lines=(await second.getTextContent()).items
    const text=lines.map(item=>item.str).join('')
    assert.match(text,/Acceptance title/)
    assert.equal(text.split('Shadow label 👩‍⚕️').length,2,'caption must preserve the complete joined emoji: '+text)
    assert.ok(lines.some(item=>item.str==='שלום'&&item.dir==='rtl'),JSON.stringify(lines.map(item=>item.str)))
  } finally { await retry.destroy() }
  await page.locator('.ribbon-tab-file').click()
  const [pngDownload]=await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button',{name:/^Export as PNG/}).click(),
  ])
  const archive=await JSZip.loadAsync(await readFile(await pngDownload.path()))
  const reference=PNG.sync.read(await archive.file('报告-01.png').async('nodebuffer'))
  const {PDFDocument}=await import('pdf-lib')
  const {width,height}=(await PDFDocument.load(fallbackBytes)).getPage(0).getSize()
  const {renderPagePreviewPng}=await import('../../../pdf/src/main/image-edit.ts')
  let verified=false
  await renderPagePreviewPng(fallbackBytes,{pageIndex:0,clip:{x:0,y:0,width,height},pxWidth:reference.width,rotate:0,excludeRects:[]},(bgra,w,h)=>{
    assert.equal(w,reference.width)
    assert.equal(h,reference.height)
    // The rotated title is to the right of the blue rectangle. Compare its ink to the editor's PNG.
    let originalInk=0, pdfInk=0, overlap=0
    for(let y=0;y<h;y++)for(let x=Math.ceil(0.35*w);x<w;x++){
      const i=4*(y*w+x)
      const original=reference.data[i]<160, printed=bgra[i+2]<160
      if(original)originalInk++
      if(printed)pdfInk++
      if(original&&printed)overlap++
    }
    assert.ok(originalInk>100)
    assert.ok(overlap/Math.max(originalInk,pdfInk)>0.9,JSON.stringify({originalInk,pdfInk,overlap}))
    verified=true
    return Buffer.alloc(0)
  })
  assert.ok(verified)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('Web shape hyperlinks echo their target and are clickable in the slide show',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Show links.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const target=await page.evaluate(async()=>{
    const element=await window.slidesApi.addElement({
      slideIndex:0,kind:'textbox',xPx:90,yPx:90,wPx:225,hPx:70,fitWidthPx:960,text:'Jump to this slide',
    })
    const slide=await window.slidesApi.setLink({slideIndex:0,sourceId:element.sourceId,target:{kind:'slide',slideIndex:0}})
    const [link]=await window.slidesApi.getSlideLinks(0)
    const node=slide.nodes.find(item=>item.sourceId===link.sourceId||item.durableId===link.sourceId)
    return window.slidesApi.getLink(0,node.sourceId)
  })
  assert.deepEqual(target,{kind:'slide',slideIndex:0})
  assert.equal((await page.evaluate(()=>window.slidesApi.save())).ok,true)
  await openDeck(f,file.fileId,'light')
  const link=await page.evaluate(async()=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const [hyperlink]=await window.slidesApi.getSlideLinks(0)
    const node=slide.nodes.find(item=>item.sourceId===hyperlink.sourceId)
    return {box:node.box,width:slide.widthPx,height:slide.heightPx}
  })
  await page.getByText('Slide Show',{exact:true}).first().click()
  const loaded=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/slides/links')&&response.request().postDataJSON().index===0)
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await loaded
  const stage=page.locator('.ss-frame > div').first()
  const stageBox=await stage.boundingBox()
  const position={
    x:(link.box.x+link.box.w/2)*stageBox.width/link.width,
    y:(link.box.y+link.box.h/2)*stageBox.height/link.height,
  }
  await expect.poll(async()=>{await stage.hover({position});return stage.evaluate(element=>element.style.cursor)}).toBe('pointer')
  await stage.click({position})
  await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
})

test('PPTX shape entrance animation keeps its link inactive until the shape appears',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Animation target.pptx')
  await openDeck(f,file.fileId,'light')
  const result=await page.evaluate(async()=>{
    const shape=await window.slidesApi.addElement({slideIndex:0,kind:'rect',xPx:150,yPx:140,wPx:200,hPx:90,fitWidthPx:960})
    const fill=await window.slidesApi.applyTxn({ops:[{op:'setFill',target:{slide:0,el:shape.sourceId},fill:'#FF0000'}]})
    const painted=(await window.slidesApi.getRenderSlides())[0].nodes.find(node=>node.fill?.color==='#FF0000')
    await window.slidesApi.setLink({slideIndex:0,sourceId:painted.sourceId,target:{kind:'slide',slideIndex:0}})
    const [link]=await window.slidesApi.getSlideLinks(0)
    const animation=await window.slidesApi.setAnimations({
      slideIndex:0,items:[{sourceId:link.sourceId,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}],
    })
    return {filled:fill?.applied,animation,saved:(await window.slidesApi.save()).ok}
  })
  assert.deepEqual(result,{filled:true,animation:true,saved:true})
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  const loaded=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/slides/animations')&&response.request().postDataJSON().index===0)
  const links=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/slides/links')&&response.request().postDataJSON().index===0)
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await Promise.all([loaded,links].map(async response=>(await response).finished()))
  const counter=page.locator('.ss-counter')
  await expect(counter).toHaveText('1 / 2')
  const stage=page.locator('.ss-frame > div').first()
  const bounds=await stage.boundingBox()
  const center={x:250*bounds.width/960,y:185*bounds.height/540}
  const centerPixel=()=>page.locator('.ss-frame canvas').first().evaluate(canvas=>{
    const x=Math.floor(250*canvas.width/960),y=Math.floor(185*canvas.height/540)
    return Array.from(canvas.getContext('2d').getImageData(x,y,1,1).data)
  })
  await expect.poll(centerPixel).not.toEqual([255,0,0,255])
  await stage.click({position:center})
  await expect.poll(centerPixel).toEqual([255,0,0,255])
  await expect(counter).toHaveText('1 / 2')
  await expect.poll(async()=>{await stage.hover({position:center});return stage.evaluate(element=>element.style.cursor)}).toBe('pointer')
  await stage.click({position:center})
  await expect(counter).toHaveText('1 / 2')
  await page.keyboard.press('ArrowRight')
  await expect(counter).toHaveText('2 / 2')
})

test('PPTX slideshow links follow the rotated shape bounds',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Rotated link.pptx')
  await openDeck(f,file.fileId,'light')
  assert.equal(await page.evaluate(async()=>{
    const shape=await window.slidesApi.addElement({slideIndex:0,kind:'rect',xPx:150,yPx:140,wPx:200,hPx:40,fitWidthPx:960})
    const slide=await window.slidesApi.editTransform({slideIndex:0,sourceId:shape.sourceId,
      fitWidthPx:960,xPx:150,yPx:140,wPx:200,hPx:40,rotationDeg:90})
    const rotated=slide.nodes.find(node=>node.box.rotationDeg===90)
    await window.slidesApi.setLink({slideIndex:0,sourceId:rotated.sourceId,target:{kind:'slide',slideIndex:0}})
    return (await window.slidesApi.save()).ok
  }),true)
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  const loaded=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/slides/links')&&response.request().postDataJSON().index===0)
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await (await loaded).finished()
  await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
  const stage=page.locator('.ss-frame > div').first()
  const bounds=await stage.boundingBox()
  const position=(x,y)=>({x:x*bounds.width/960,y:y*bounds.height/540})
  await expect.poll(async()=>{await stage.hover({position:position(250,105)});return stage.evaluate(element=>element.style.cursor)}).toBe('pointer')
  await stage.click({position:position(250,105)})
  await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
  await stage.click({position:position(165,160)})
  await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
})

test('Web presenter shows the speaker notes draft after a rejected write',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Presenter notes draft.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  let rejected=false
  await page.route('**/slides/apply',route=>{
    if(route.request().postDataJSON().ops.some(op=>op.op==='setNotes')){
      rejected=true
      return route.fulfill({status:503,body:'temporarily unavailable'})
    }
    return route.continue()
  })
  const draft='Read these revised opening remarks'
  const editor=page.locator('.notes-pane textarea')
  await editor.fill(draft)
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  await expect.poll(()=>rejected).toBe(true)
  await expect(page.locator('.pv-notes')).toHaveText(draft)
  await page.keyboard.press('Escape')
  await expect(editor).toHaveValue(draft)
})

test('Web presenter plays the current slide while later notes and animations load',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Presenter animation.pptx')
  await openDeck(f,file.fileId,'light')
  await page.evaluate(async()=>{
    await window.slidesApi.setNotes({slideIndex:0,text:'Opening remarks'})
    await window.slidesApi.setNotes({slideIndex:1,text:'Closing remarks'})
    const shape=await window.slidesApi.addElement({slideIndex:0,kind:'rect',xPx:150,yPx:140,wPx:200,hPx:90,fitWidthPx:960})
    await window.slidesApi.applyTxn({ops:[{op:'setFill',target:{slide:0,el:shape.sourceId},fill:'#FF0000'}]})
    const painted=(await window.slidesApi.getRenderSlides())[0].nodes.find(node=>node.fill?.color==='#FF0000')
    await window.slidesApi.setAnimations({slideIndex:0,items:[{sourceId:painted.sourceId,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}]})
    await window.slidesApi.save()
  })
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  const gates=[Promise.withResolvers(),Promise.withResolvers()]
  const started=[Promise.withResolvers(),Promise.withResolvers()]
  await page.route('**/slides/animations',async route=>{
    const index=route.request().postDataJSON().index
    started[index].resolve()
    await gates[index].promise
    await route.continue()
  })
  const label=page.locator('.pv-nav-label')
  const color=canvas=>canvas.first().evaluate(canvas=>{
    const x=Math.floor(250*canvas.width/960),y=Math.floor(185*canvas.height/540)
    return Array.from(canvas.getContext('2d').getImageData(x,y,1,1).data)
  })
  const presenterCanvas=page.locator('.pv-stagebox canvas')
  let audience
  try {
    await page.getByRole('button',{name:'Presenter View',exact:true}).click()
    await started[0].promise
    await page.keyboard.press('ArrowRight')
    await expect(label).toHaveText('Slide 1 of 2')
    assert.equal(await page.evaluate(()=>window.slidesApi.audienceReady()),null)
    gates[0].resolve()
    await started[1].promise
    await expect(page.locator('.pv-notes')).toHaveText('Opening remarks')
    const popup=page.waitForEvent('popup')
    await page.getByRole('button',{name:'Open Audience Window',exact:true}).click()
    audience=await popup
    const audienceCanvas=audience.locator('.ss-frame canvas')
    await expect(audienceCanvas.first()).toBeVisible()
    await expect(audience.locator('body')).not.toContainText('Opening remarks')
    await expect.poll(()=>color(audienceCanvas)).not.toEqual([255,0,0,255])
    await expect.poll(()=>color(presenterCanvas)).not.toEqual([255,0,0,255])
    await page.keyboard.press('ArrowRight')
    await expect.poll(()=>color(presenterCanvas)).toEqual([255,0,0,255])
    await expect.poll(()=>color(audienceCanvas)).toEqual([255,0,0,255])
    await expect(label).toHaveText('Slide 1 of 2')
    await page.keyboard.press('ArrowRight')
    await expect(label).toHaveText('Slide 2 of 2')
    await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.audienceReady())?.idx)).toBe(0)
    await page.keyboard.press('ArrowRight')
    await expect(page.locator('.pv-end')).toHaveCount(0)
    await expect.poll(()=>color(audienceCanvas)).toEqual([255,0,0,255])
    await page.keyboard.press('b')
    await expect(audience.locator('.ss-black')).toBeVisible()
    await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.audienceReady())?.black)).toBe(true)
    await page.keyboard.press('b')
  } finally { for(const gate of gates)gate.resolve() }
  await expect(page.locator('.pv-notes')).toHaveText('Closing remarks')
  await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.audienceReady())?.idx)).toBe(1)
  await expect.poll(()=>color(audience.locator('.ss-frame canvas'))).not.toEqual([255,0,0,255])
  await audience.keyboard.press('ArrowLeft')
  await expect(page.locator('.pv-notes')).toHaveText('Opening remarks')
  await expect.poll(()=>color(presenterCanvas)).toEqual([255,0,0,255])
  await expect.poll(()=>color(audience.locator('.ss-frame canvas'))).toEqual([255,0,0,255])
  await audience.keyboard.press('End')
  await expect(label).toHaveText('Slide 2 of 2')
  await audience.keyboard.press('1')
  await audience.keyboard.press('Escape')
  await expect(label).toHaveText('Slide 2 of 2')
  await audience.keyboard.press('1')
  await audience.keyboard.press('Enter')
  await expect(label).toHaveText('Slide 1 of 2')
  await audience.keyboard.press('w')
  await expect(audience.locator('.ss-white')).toBeVisible()
  await audience.keyboard.press('ArrowRight')
  await expect(audience.locator('.ss-white')).toHaveCount(0)
  await expect(label).toHaveText('Slide 1 of 2')
  // Escape closes the popup on keydown. The popup cannot receive the matching keyup.
  await Promise.all([audience.waitForEvent('close'),audience.keyboard.down('Escape')])
  await expect(page.locator('.presenter')).toHaveCount(0)
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  await expect(page.locator('.pv-notes')).toHaveText('Opening remarks')
  await page.keyboard.press('ArrowRight')
  await expect.poll(()=>color(presenterCanvas)).toEqual([255,0,0,255])
  await page.keyboard.press('b')
  await page.getByRole('button',{name:/Use Slide Show/}).click()
  await expect(page.locator('.presenter')).toHaveCount(0)
  await expect(page.locator('.slideshow .ss-black')).toBeVisible()
  await page.keyboard.press('b')
  await expect.poll(()=>color(page.locator('.ss-frame canvas'))).toEqual([255,0,0,255])
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
  await page.keyboard.press('Escape')
  await expect(page.locator('.slideshow')).toHaveCount(0)
})

test('Web presenter opens and exits without a second display or an unhandled error',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'presenter.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  await expect(page.locator('.presenter')).toBeVisible()
  await expect(page.locator('.pv-notes')).toBeVisible()
  await expect(page.getByRole('button',{name:/Swap Displays/})).toHaveCount(0)
  await page.getByRole('button',{name:/End Show/}).click()
  await expect(page.locator('.presenter')).toHaveCount(0)
  assert.deepEqual(errors,[])
})

test('Web Save as Picture downloads a transparent PNG from the selection context menu',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const archive=await JSZip.loadAsync(await readFile(deckFixture))
  const slidePath='ppt/slides/slide1.xml'
  const slide=await archive.file(slidePath).async('string')
  assert.ok(slide.includes('name="TextBox 2"'))
  archive.file(slidePath,slide.replace('name="TextBox 2"',`name="CON.${'图'.repeat(100)}"`))
  const {file}=await importFile(f,f.alice.token,await archive.generateAsync({type:'nodebuffer'}),'picture.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const point=await page.evaluate(async()=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(item=>item.type==='text'&&!item.decoration)
    const canvas=document.querySelector('.stage-rel')
    if(!node||!canvas)return null
    const box=canvas.getBoundingClientRect()
    return {x:box.left+node.box.centerX*box.width/slide.widthPx,y:box.top+node.box.centerY*box.height/slide.heightPx}
  })
  assert.ok(point)
  await page.mouse.click(point.x,point.y,{button:'right'})
  const [download]=await Promise.all([
    page.waitForEvent('download',{timeout:8000}),
    page.getByText('Save as Picture…',{exact:true}).click({timeout:6000}),
  ])
  assert.equal(download.suggestedFilename(),'_CON.'+'图'.repeat(82)+'.png')
  const directory=await mkdtemp(join(tmpdir(),'slides-picture-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const path=join(directory,download.suggestedFilename())
  await download.saveAs(path)
  const png=await readFile(path)
  assert.deepEqual([...png.subarray(0,8)],[137,80,78,71,13,10,26,10])
  assert.ok(imageSizeFromBytes(png)?.w>0)
  const alpha=PNG.sync.read(png).data.filter((_,index)=>index%4===3)
  assert.ok(alpha.some(value=>value===0)&&alpha.some(value=>value>0))
})

test('Web picture background and shape fill round-trip through a saved PPTX',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'fill.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.getByRole('button',{name:'Design',exact:true}).click()
  await page.getByRole('button',{name:'Format Background',exact:true}).click()
  const [chooser]=await Promise.all([
    page.waitForEvent('filechooser',{timeout:7000}),
    page.getByRole('button',{name:'Picture Fill',exact:true}).click(),
  ])
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64')
  await chooser.setFiles({name:'tile.png',mimeType:'image/png',buffer:image})
  await expect(page.locator('.fp-bg-preview')).toBeVisible()
  await page.getByRole('button',{name:'Tile',exact:true}).click()
  await expect(page.getByRole('button',{name:'Tile',exact:true})).toHaveClass(/active/)
  await page.getByRole('button',{name:'Apply To All',exact:true}).click()
  await expect.poll(()=>page.evaluate(async()=>{
    const slides=await window.slidesApi.getRenderSlides()
    return slides.every(slide=>slide.background.kind==='image'&&slide.background.mode==='tile')
  })).toBe(true)
  const filled=await page.evaluate(async base64=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(item=>item.type==='text'&&!item.decoration)
    if(!node)return false
    const result=await window.slidesApi.editImageFill({slideIndex:0,targets:[{sourceId:node.sourceId}],mode:'stretch',source:{base64,ext:'png'}})
    return !!result
  },image.toString('base64'))
  assert.equal(filled,true)
  const saved=await page.evaluate(()=>window.slidesApi.save())
  assert.equal(saved.ok,true)
  const revision=(await f.files.openFile(f.alice.token,file.fileId)).file.revision
  assert.notEqual(revision,file.revision)
  const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,revision))
  assert.match(await archive.file('ppt/slides/slide1.xml').async('string'),/<a:blipFill rotWithShape="1">/)
  await openDeck(f,file.fileId,'light')
  assert.equal(await page.evaluate(async()=>{
    const slides=await window.slidesApi.getRenderSlides()
    return slides.every(slide=>slide.background.kind==='image'&&slide.background.mode==='tile')
  }),true)
  assert.deepEqual(errors,[])
})

test('Web Edit Points uses the rendered slide width when converting canvas coordinates',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const session=await openIsolatedPptxSession({fileId:'edit-points-viewport',revision:'r-1',bytes:await readFile(deckFixture)},{unsafeTestOnly:true,timeoutMs:60000})
  t.after(()=>session.close())
  const geometry={x:3000000,y:4500000,cx:2100000,cy:1300000}
  const added=await session.apply(0,[{op:'addElement',target:{slide:0},kind:'rect',offset:geometry,fill:'#137970'}])
  assert.equal(added.transaction.applied,true)
  const {file}=await importFile(f,f.alice.token,Buffer.from((await session.exportBytes(added.generation)).bytes),'edit-points.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const points=await page.evaluate(async()=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const rect=slide.nodes.findLast(node=>node.type==='shape'&&!node.decoration)
    const stage=document.querySelector('.stage-rel')?.getBoundingClientRect()
    if(!rect||!stage)return null
    const sx=stage.width/slide.widthPx,sy=stage.height/slide.heightPx
    return {
      width:slide.widthPx,
      corner:{x:stage.left+rect.box.x*sx,y:stage.top+rect.box.y*sy},
      center:{x:stage.left+rect.box.centerX*sx,y:stage.top+rect.box.centerY*sy},
    }
  })
  assert.ok(points)
  assert.equal(points.width,960)
  await page.mouse.click(points.center.x,points.center.y,{button:'right'})
  await page.getByText('Edit Points',{exact:true}).click()
  const request=page.waitForRequest(candidate=>candidate.url().endsWith('/slides/apply')&&candidate.postDataJSON()?.ops?.[0]?.op==='setShapeCustomGeometry',{timeout:8000})
  await page.mouse.move(points.corner.x,points.corner.y)
  await page.mouse.down()
  await page.mouse.move(points.corner.x+24,points.corner.y+14,{steps:8})
  await page.mouse.up()
  const {ops:[commit]}=(await request).postDataJSON()
  assert.ok(Math.abs(commit.path.w-geometry.cx)<=1)
  assert.ok(Math.abs(commit.path.h-geometry.cy)<=1)
  assert.ok(commit.path.cmds.some(command=>command.pts.some(value=>value!==0&&value!==geometry.cx&&value!==geometry.cy)))
})

test('Web reads existing footer and timed transitions without changing the deck',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const {openPptx,applyHeaderFooter,savePptx}=await import('@genoffice/pptx-engine')
 const deck=await openPptx(await readFile(deckFixture))
 assert.equal(applyHeaderFooter(deck,{footer:'Existing Web footer',slideNum:true}),true)
 const zip=await JSZip.loadAsync(await savePptx(deck))
 const part='ppt/slides/slide1.xml'
 const xml=await zip.file(part).async('string')
 zip.file(part,xml.replace('</p:sld>','<p:transition advClick="0" advTm="900"><p:fade/></p:transition></p:sld>'))
 const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'show-settings.pptx')
 await f.preferences.update(f.alice.token,{theme:'light'})
 await openDeck(f,file.fileId,'light')
 await page.getByText('Insert',{exact:true}).first().click()
 await page.getByRole('button',{name:'Header & Footer',exact:true}).click()
 const footer=page.getByRole('dialog',{name:'Header and Footer',exact:true})
 await expect(footer.getByRole('checkbox',{name:'Footer',exact:true})).toBeChecked()
 await expect(footer.getByPlaceholder('Footer text')).toHaveValue('Existing Web footer')
 await expect(footer.getByRole('checkbox',{name:'Slide number',exact:true})).toBeChecked()
 await page.keyboard.press('Escape')
 await page.getByText('Transitions',{exact:true}).first().click()
 await expect(page.getByRole('button',{name:'Fade',exact:true})).toHaveClass(/\bactive\b/)
 assert.equal(await page.evaluate(async()=>(await window.slidesApi.getShowTiming(0)).advanceMs),900)
 await page.getByText('Slide Show',{exact:true}).first().click()
 await page.getByRole('button',{name:'From Beginning',exact:true}).click()
 await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
 await page.keyboard.press('Escape')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('Web skips disabled shape animations in both presentation modes',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {openPptx,savePptx,setShowNarration,setSlideAnimations,elementSpid}=await import('@genoffice/pptx-engine')
  const deck=await openPptx(await readFile(deckFixture))
  const spid=elementSpid(deck.deck.slides[0].elements[0])
  assert.ok(spid!=null)
  setSlideAnimations(deck.deck.slides[0],[{spid,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}])
  setShowNarration(deck)
  const zip=await JSZip.loadAsync(await savePptx(deck))
  const props=await zip.file('ppt/presProps.xml').async('string')
  zip.file('ppt/presProps.xml',props.replace('<p:showPr ', '<p:showPr showAnimation="0" '))
  const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'Static show.pptx')
  await openDeck(f,file.fileId,'light')
  assert.equal(await page.evaluate(async()=>(await window.slidesApi.getAnimations(0))[0].effect),'appear')
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await expect(page.locator('.ss-frame canvas').first()).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
  await page.keyboard.press('Escape')
  await page.locator('.thumb').first().click()
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  const [audience]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button',{name:'Open Audience Window',exact:true}).click()])
  await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
  await expect(page.locator('.pv-nav-label')).toHaveText('Slide 1 of 2')
  await audience.keyboard.press('ArrowRight')
  await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 2')
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})

test('Web loops a timed slide show and replays animations when only one slide is visible',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {openPptx,savePptx,setShowNarration,setSlideHidden,setSlideAdvanceTime,setSlideAnimations,elementSpid}=await import('@genoffice/pptx-engine')
  const deck=await openPptx(await readFile(deckFixture))
  setShowNarration(deck)
  for(const single of [false,true]){
    setSlideHidden(deck.deck.slides[1],single)
    setSlideAdvanceTime(deck.deck.slides[1],700)
    if(single){
      const spid=elementSpid(deck.deck.slides[0].elements[0])
      assert.ok(spid!=null)
      setSlideAnimations(deck.deck.slides[0],[{spid,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}])
    }
    const zip=await JSZip.loadAsync(await savePptx(deck))
    const props=await zip.file('ppt/presProps.xml').async('string')
    zip.file('ppt/presProps.xml',props.replace('<p:showPr ','<p:showPr loop="1" '))
    const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'Loop.pptx')
    await openDeck(f,file.fileId,'light')
    await page.getByText('Slide Show',{exact:true}).first().click()
    if(!single){
      await page.getByRole('button',{name:'From Beginning',exact:true}).click()
      await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
      await page.keyboard.press('ArrowRight')
      await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
      const counter=page.locator('.ss-counter')
      await page.keyboard.press('b')
      await expect(page.locator('.ss-black')).toBeVisible()
      await page.waitForTimeout(1000)
      await expect(counter).toHaveText('2 / 2')
      await page.keyboard.press('b')
      await expect(counter).toHaveText('1 / 2')
      await page.keyboard.press('ArrowRight')
      await expect(counter).toHaveText('2 / 2')
      await page.locator('.slideshow').click({button:'right'})
      const menu=page.locator('.ctx-menu')
      await expect(menu).toBeVisible()
      await page.waitForTimeout(1000)
      await expect(counter).toHaveText('2 / 2')
      await menu.getByRole('button',{name:'Next',exact:true}).click()
      await expect(counter).toHaveText('1 / 2')
      await page.keyboard.press('ArrowRight')
      await expect(counter).toHaveText('2 / 2')
      await page.keyboard.press('g')
      await expect(page.locator('.ss-grid-item').nth(1)).toBeFocused()
      await page.waitForTimeout(1000)
      await expect(page.locator('.ss-counter')).toHaveText('2 / 2')
      await page.keyboard.press('Escape')
      await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
      await page.keyboard.press('Escape')
      await expect(page.locator('.slideshow')).toHaveCount(0)
    }else{
      await page.getByRole('button',{name:'Presenter View',exact:true}).click()
      const [audience]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button',{name:'Open Audience Window',exact:true}).click()])
      await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
      const cursor=()=>page.evaluate(async()=>{const s=await window.slidesApi.audienceReady();return [s.idx,s.played,s.ended]})
      for(let pass=0;pass<2;pass++){
        await audience.keyboard.press('ArrowRight')
        await expect.poll(cursor).toEqual([0,1,false])
        await audience.keyboard.press('ArrowRight')
        await expect.poll(cursor).toEqual([0,0,false])
        await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
      }
      await page.getByRole('button',{name:/End Show/}).click()
    }
    assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  }
})

test('Web respects saved slide timings in presenter and audience windows',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {openPptx,savePptx,setShowNarration,setSlideAdvanceTime,insertBlankSlide,elementSpid,setSlideAnimations}=await import('@genoffice/pptx-engine')
  const deck=await openPptx(await readFile(deckFixture))
  assert.ok(insertBlankSlide(deck,1))
  setSlideAdvanceTime(deck.deck.slides[1],1000)
  setSlideAdvanceTime(deck.deck.slides[2],1000)
  const spid=elementSpid(deck.deck.slides[1].elements[0])
  assert.ok(spid!=null)
  setSlideAnimations(deck.deck.slides[1],[{spid,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}])
  setShowNarration(deck)
  const zip=await JSZip.loadAsync(await savePptx(deck))
  const props=await zip.file('ppt/presProps.xml').async('string')
  assert.match(props,/useTimings="1"/)
  for(const enabled of [true,false]){
    zip.file('ppt/presProps.xml',props.replace('useTimings="1"',enabled?'useTimings="1"':'useTimings="false"'))
    const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),enabled?'Timed.pptx':'Manual.pptx')
    await openDeck(f,file.fileId,'light',3)
    assert.equal(await page.evaluate(async()=>(await window.slidesApi.getShowTiming(1)).advanceMs),1000)
    await page.getByText('Slide Show',{exact:true}).first().click()
    await page.getByRole('button',{name:'Presenter View',exact:true}).click()
    const [audience]=await Promise.all([
      page.waitForEvent('popup'),page.getByRole('button',{name:'Open Audience Window',exact:true}).click(),
    ])
    await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
    await audience.keyboard.press('ArrowRight')
    await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 3')
    const syncedIndex=()=>page.evaluate(async()=>(await window.slidesApi.audienceReady())?.idx)
    if(enabled){
      await audience.keyboard.press('w')
      await expect(audience.locator('.ss-white')).toBeVisible()
      await page.waitForTimeout(1300)
      await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 3')
      await expect.poll(syncedIndex).toBe(1)
      await audience.keyboard.press('ArrowRight')
      await expect(audience.locator('.ss-white')).toHaveCount(0)
      await expect.poll(syncedIndex).toBe(2)
      await expect(page.locator('.pv-end')).toBeVisible()
      await expect(audience.locator('.ss-end')).toBeVisible()
      await audience.keyboard.press('ArrowLeft')
      await expect(page.locator('.pv-end')).toHaveCount(0)
      await audience.keyboard.press('ArrowLeft')
      await expect.poll(syncedIndex).toBe(1)
      await audience.keyboard.press('ArrowLeft')
      await expect.poll(syncedIndex).toBe(0)
      // An expired timer from either abandoned slide must not advance this untimed page.
      await page.waitForTimeout(1300)
      await expect(page.locator('.pv-nav-label')).toHaveText('Slide 1 of 3')
      await expect(page.locator('.pv-end')).toHaveCount(0)
    }else{
      await expect.poll(syncedIndex).toBe(1)
      await page.waitForTimeout(1300)
      await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 3')
      await expect(page.locator('.pv-end')).toHaveCount(0)
      await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
      await audience.keyboard.press('ArrowRight')
      await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi.audienceReady())?.played)).toBe(1)
      await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 3')
      await audience.keyboard.press('ArrowRight')
      await expect.poll(syncedIndex).toBe(2)
      await audience.keyboard.press('ArrowRight')
      await expect(audience.locator('.ss-end')).toBeVisible()
    }
    await page.getByRole('button',{name:/End Show/}).click()
    await expect(page.locator('.presenter')).toHaveCount(0)
    if(!enabled){
      await page.getByRole('button',{name:'From Beginning',exact:true}).click()
      await expect(page.locator('.ss-counter')).toHaveText('1 / 3')
      await page.keyboard.press('ArrowRight')
      await expect(page.locator('.ss-counter')).toHaveText('2 / 3')
      await page.waitForTimeout(1300)
      await expect(page.locator('.ss-counter')).toHaveText('2 / 3')
      await page.keyboard.press('Escape')
    }
    assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  }
})

test('Web preserves the fixed slide date and reads Morph pairing keys for each rendered page',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const {openPptx,applyHeaderFooter,setSlideTransition,savePptx}=await import('@genoffice/pptx-engine')
 const deck=await openPptx(await readFile(deckFixture))
 assert.equal(applyHeaderFooter(deck,{date:'Fixed April date',dateAuto:false}),true)
 setSlideTransition(deck.deck.slides[1],'morph')
 const {file}=await importFile(f,f.alice.token,Buffer.from(await savePptx(deck)),'fixed-date-morph.pptx')
 await f.preferences.update(f.alice.token,{theme:'light'})
 await openDeck(f,file.fileId,'light')
 await page.getByText('Insert',{exact:true}).first().click()
 await page.getByRole('button',{name:'Header & Footer',exact:true}).click()
 const footer=page.getByRole('dialog',{name:'Header and Footer',exact:true})
 await expect(footer.getByRole('checkbox',{name:'Date and time',exact:true})).toBeChecked()
 await expect(footer.getByRole('checkbox',{name:/Update automatically/})).not.toBeChecked()
 await expect(footer.getByRole('textbox')).toHaveValue('Fixed April date')
 await footer.getByRole('button',{name:'Apply to All',exact:true}).click()
 await expect.poll(()=>page.evaluate(()=>window.slidesApi.isDirty())).toBe(true)
 assert.equal((await page.evaluate(()=>window.slidesApi.save())).ok,true)
 const saved=(await f.files.openFile(f.alice.token,file.fileId)).file
 const archive=await JSZip.loadAsync(await f.files.readFile(f.alice.token,saved.fileId,saved.revision))
 for(const part of ['ppt/slides/slide1.xml','ppt/slides/slide2.xml']){
  const xml=await archive.file(part).async('string')
  assert.match(xml,/<a:t>Fixed April date<\/a:t>/)
  assert.doesNotMatch(xml,/<a:fld\b[^>]*type="datetime/)
 }
 await openDeck(f,file.fileId,'light')
 const presentation=await page.evaluate(async()=>{
  const slides=await window.slidesApi.getRenderSlides()
  const [first,second,transition]=await Promise.all([
   window.slidesApi.getShapeKeys(0),window.slidesApi.getShapeKeys(1),window.slidesApi.getTransition(1),
  ])
  const sameShape=[first,second].map(keys=>keys.find(key=>key.name==='Shape 3'))
  return {
   transition,
   shapeIds:sameShape.map(key=>key?.spid),
   rendered:sameShape.map((key,index)=>slides[index].nodes.some(node=>!node.decoration&&node.sourceId===key?.sourceId)),
  }
 })
 assert.deepEqual(presentation,{transition:'morph',shapeIds:[3,3],rendered:[true,true]})
})

test('Web saves a pointer-drawn PPTX stroke with its original vector data',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'ink.pptx')
 await f.preferences.update(f.alice.token,{theme:'light'})
 await openDeck(f,file.fileId,'light')
 await page.getByText('Draw',{exact:true}).first().click()
 await page.getByRole('button',{name:'Pencil',exact:true}).first().click()
 const overlay=page.locator('.ink-overlay').first()
 await expect(overlay).toBeVisible()
 const box=await overlay.boundingBox()
 assert.ok(box)
 await page.route('**/slides/media',async route=>{
  await new Promise(resolve=>setTimeout(resolve,500))
  await route.continue()
 })
 for(const offset of [0,16]){
  await page.mouse.move(box.x+65,box.y+70+offset)
  await page.mouse.down()
  await page.mouse.move(box.x+110,box.y+90+offset,{steps:4})
  await page.mouse.up()
 }
 const readInk=()=>page.evaluate(async()=>{
  const slides=await window.slidesApi.getRenderSlides()
  return slides?.[0].nodes.filter(node=>node.type==='picture'&&node.name?.startsWith('aislides-ink')).map(node=>node.descr)??[]
 })
 await expect.poll(async()=> (await readInk()).length).toBe(2)
 const payload=await readInk()
 assert.ok(payload.every(value=>JSON.parse(value).tool==='pencil'))
 const saved=await page.evaluate(()=>window.slidesApi.save())
 assert.equal(saved.ok,true,JSON.stringify(saved))
 await page.reload()
 await expect(page.locator('.app-main')).toBeVisible({timeout:45000})
 await expect.poll(readInk,{timeout:30000}).toEqual(payload)
 assert.notEqual((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
})


test('Web presenter and audience hide a narration poster while playing its audio',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Narrated show.pptx')
  await openDeck(f,file.fileId,'light')
  const {encodeWav}=await import('../../../slides/src/renderer/narration/wav.ts')
  const wav=Buffer.from(encodeWav(new Float32Array(48000).fill(0.25),24000)).toString('base64')
  assert.equal(await page.evaluate(async base64=>{
    const recorded=await window.slidesApi.saveRecording({slides:[{slideIndex:1,wavBase64:base64,durationMs:2000,advanceMs:60000}]})
    const ordinary=await window.slidesApi.addMediaBytes({slideIndex:1,kind:'audio',ext:'wav',name:'Narration',base64,fitWidthPx:960})
    return !!recorded&&!!ordinary&&(await window.slidesApi.save()).ok
  },wav),true)
  await openDeck(f,file.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  const [audience]=await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button',{name:'Open Audience Window',exact:true}).click(),
  ])
  await expect(audience.locator('.ss-frame canvas').first()).toBeVisible()
  await audience.keyboard.press('ArrowRight')
  await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 2')
  const preview=page.locator('.pv-stagebox'),screen=audience.locator('.ss-frame')
  for(const stage of [preview,screen]) {
    await expect(stage.locator('audio')).toHaveCount(2)
    await expect(stage.locator('audio + span')).toHaveCount(1)
  }
  const narration='audio:not(:has(+ span))'
  assert.equal(await preview.locator(narration).evaluate(audio=>audio.muted),true)
  assert.equal(await screen.locator(narration).evaluate(audio=>audio.muted),false)
  await expect.poll(()=>screen.locator(narration).evaluate(audio=>audio.currentTime)).toBeGreaterThan(0)
  await audience.keyboard.press('ArrowLeft')
  await expect(screen.locator('audio')).toHaveCount(0)
  await page.getByRole('button',{name:/End Show/}).click()
  const saved=await f.files.openFile(f.alice.token,file.fileId)
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,saved.file.revision))
  const props=await zip.file('ppt/presProps.xml').async('string')
  assert.match(props,/showNarration="1"/)
  zip.file('ppt/presProps.xml',props.replace('showNarration="1"','showNarration="0"'))
  const silent=(await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'Silent narration.pptx')).file
  await openDeck(f,silent.fileId,'light')
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'Presenter View',exact:true}).click()
  const [silentAudience]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button',{name:'Open Audience Window',exact:true}).click()])
  await expect(silentAudience.locator('.ss-frame canvas').first()).toBeVisible()
  await silentAudience.keyboard.press('ArrowRight')
  await expect(page.locator('.pv-nav-label')).toHaveText('Slide 2 of 2')
  for(const stage of [preview,silentAudience.locator('.ss-frame')]){
    await expect(stage.locator('audio + span')).toHaveCount(1)
    await expect(stage.locator('audio')).toHaveCount(1)
  }
  await page.getByRole('button',{name:/End Show/}).click()
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  await expect(page.locator('.ss-counter')).toHaveText('1 / 2')
  await page.keyboard.press('ArrowRight')
  const ordinary=page.locator('.slideshow audio')
  await expect(page.locator('.slideshow audio + span')).toHaveCount(1)
  await expect(ordinary).toHaveCount(1)
  await page.locator('.slideshow audio + span').click()
  await expect.poll(()=>ordinary.evaluate(el=>el.currentTime)).toBeGreaterThan(0)
  assert.equal((await page.evaluate(()=>window.slidesApi.getShowTiming(1))).narrationIds.length,1)
  assert.equal((await f.files.openFile(f.alice.token,silent.fileId)).file.revision,silent.revision)
})

test('Web records microphone narration, saves it, and plays and clears it after reopening',{timeout:90000},async t=>{
  const f=await fixture(t,['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'])
  const {page}=f
  const initial=(await importFile(f,f.alice.token,await readFile(deckFixture),'narration.pptx')).file
  await f.preferences.update(f.alice.token,{theme:'light'})
  await page.context().grantPermissions(['microphone'],{origin:f.origin})
  await openDeck(f,initial.fileId,'light')

  const showTab=page.getByText('Slide Show',{exact:true}).first()
  await showTab.click()
  await page.getByRole('button',{name:'Record',exact:true}).click()
  await page.getByRole('button',{name:'Record from Current Slide',exact:true}).click()
  await expect(page.locator('.ss-record-dot.on')).toBeVisible()
  // The recorder emits data in 1s slices, so wait for a real, decodable take.
  await page.waitForTimeout(1800)
  await page.keyboard.press('Escape')
  const savePrompt=page.locator('.modal').filter({hasText:'Record Narration'})
  await expect(savePrompt).toBeVisible()
  await savePrompt.getByRole('button',{name:'Save',exact:true}).click()
  await expect(savePrompt).toBeHidden()
  const timing=()=>page.evaluate(()=>window.slidesApi.getShowTiming(0))
  await expect.poll(async()=> (await timing()).narrationIds.length).toBe(1)
  assert.ok((await timing()).advanceMs>1000)
  assert.equal((await f.files.openFile(f.alice.token,initial.fileId)).file.revision,initial.revision)

  await page.locator('.ribbon-tab-file').click()
  const [download]=await Promise.all([
    page.waitForEvent('download',{timeout:20000}),
    page.locator('.dyoffice-slides-download').click(),
  ])
  const archive=await JSZip.loadAsync(await readFile(await download.path()))
  const wavParts=archive.file(/^ppt\/media\/.+\.wav$/)
  assert.equal(wavParts.length,1)
  const wav=await wavParts[0].async('nodebuffer')
  assert.equal(wav.subarray(0,4).toString(),'RIFF')

  await openDeck(f,initial.fileId,'light')
  const reopened=await timing()
  assert.equal(reopened.narrationIds.length,1)
  const animations=await page.evaluate(()=>window.slidesApi.getAnimations(0))
  assert.ok(animations.some(item=>item.effect==='mediaPlay'&&item.sourceId===reopened.narrationIds[0]))
  await showTab.click()
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  const audio=page.locator('.slideshow audio').first()
  await expect(audio).toHaveAttribute('src',/^blob:/)
  await expect.poll(()=>audio.evaluate(el=>el.currentTime),{intervals:[100,150,200]}).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.slideshow')).toHaveCount(0)
  await page.getByRole('button',{name:'Record',exact:true}).click()
  await page.getByRole('button',{name:'Clear Narration on All Slides',exact:true}).click()
  await expect.poll(async()=> (await timing()).narrationIds.length).toBe(0)

  // Exercise the browser stop and keep-take path using a shortened normal limit.
  await page.evaluate(()=>Object.assign(window.slidesApi.recordingLimits,{totalMs:1200}))
  await page.getByRole('button',{name:'Record',exact:true}).click()
  await page.getByRole('button',{name:'Record from Current Slide',exact:true}).click()
  await expect(savePrompt.getByText('Recording stopped at the Web recording limit. You can save this take.')).toBeVisible()
  await expect(savePrompt.getByRole('button',{name:'Save',exact:true})).toBeEnabled()
  await savePrompt.getByRole('button',{name:"Don't Save",exact:true}).click()
})

test('Web drops a mixed batch of pictures and audio on one slide and preserves the saved bytes',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const original=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,original,'Mixed media drop.pptx')
  await openDeck(f,file.fileId,'light')
  const files=['image/png','image/png','application/octet-stream'].map((type,index)=>{
    const image=new PNG({width:16+index*4,height:12})
    image.data.fill(40+index*75)
    return {name:`drop-${index}.PNG`,type,bytes:PNG.sync.write(image)}
  })
  const audio=Buffer.alloc(44+320)
  audio.write('RIFF');audio.writeUInt32LE(audio.length-8,4);audio.write('WAVEfmt ',8)
  audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22)
  audio.writeUInt32LE(8000,24);audio.writeUInt32LE(16000,28);audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34)
  audio.write('data',36);audio.writeUInt32LE(audio.length-44,40)
  files.splice(1,0,{name:'note.wav',type:'',bytes:audio})
  const nodes=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes)
  const initialNodeCount=(await nodes()).length
  const mediaKinds=async()=> (await nodes()).slice(initialNodeCount).map(node=>node.media??node.type)
  await page.locator('.stage-rel').evaluate((stage,files)=>{
    const transfer=new DataTransfer()
    for(const {name,type,base64} of files)transfer.items.add(new File([Uint8Array.from(atob(base64),value=>value.charCodeAt(0))],name,{type}))
    const rect=stage.getBoundingClientRect()
    stage.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:rect.left+rect.width/3,clientY:rect.top+rect.height/3}))
  },files.map(({name,type,bytes})=>({name,type,base64:bytes.toString('base64')})))
  await expect.poll(mediaKinds,{timeout:15000}).toEqual(['picture','audio','picture','picture'])
  const checkDroppedFrames=async()=>{
    const slide=await page.evaluate(async()=>(await window.slidesApi.getRenderSlides())[0])
    const dropped=slide.nodes.slice(initialNodeCount)
    const pictures=dropped.filter(node=>node.type==='picture'&&!node.media)
    assert.deepEqual(pictures.map(({box})=>[box.w,box.h].map(size=>Math.round(size*1280/slide.widthPx))),[[32,24],[40,24],[48,24]])
    for(const {box} of dropped){
      assert.ok(Math.abs(box.centerX-slide.widthPx/3)<2,'centered on the horizontal drop position')
      assert.ok(Math.abs(box.centerY-slide.heightPx/3)<2,'centered on the vertical drop position')
    }
  }
  await checkDroppedFrames()
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  const savedMedia=await Promise.all(saved.file(/^ppt\/media\//).map(part=>part.async('nodebuffer')))
  for(const {name,bytes} of files)assert.ok(savedMedia.some(part=>part.equals(bytes)),name)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
  await openDeck(f,file.fileId,'light')
  await expect.poll(mediaKinds).toEqual(['picture','audio','picture','picture'])
  await checkDroppedFrames()
})

test('Web inserts embedded video and audio, then reopens and plays the saved deck',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await page.goto(f.origin+'/api/v1/auth/csrf')
  const encoded=await page.evaluate(async()=>{
    const canvas=document.createElement('canvas')
    canvas.width=64
    canvas.height=48
    const context=canvas.getContext('2d')
    const stream=canvas.captureStream(25)
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm'})
    const chunks=[]
    recorder.addEventListener('dataavailable',event=>chunks.push(event.data))
    const stopped=new Promise(resolve=> recorder.addEventListener('stop',resolve,{once:true}))
    recorder.start()
    for(let frame=0;frame<30;frame++){
      context.fillStyle=frame%2?'#bf4221':'#154582'
      context.fillRect(0,0,64,48)
      await new Promise(resolve=>setTimeout(resolve,40))
    }
    recorder.stop()
    await stopped
    stream.getTracks().forEach(track=>track.stop())
    const bytes=new Uint8Array(await new Blob(chunks).arrayBuffer())
    return btoa(String.fromCharCode(...bytes))
  })
  const video=Buffer.from(encoded,'base64')
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'embedded-video.pptx')
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'Insert',exact:true}).click()
  const insert=page.getByRole('button',{name:'Video',exact:true})
  await expect(insert).toBeEnabled()
  const rejected=page.waitForResponse(response=>response.url().endsWith('/slides/embedded-media'))
  await assert.rejects(page.evaluate(async()=>window.slidesApi.addMediaBytes({slideIndex:0,kind:'video',ext:'webm',fitWidthPx:960,base64:btoa('plain text, not a media file')})),/supported audio or video/)
  assert.equal((await rejected).status(),400)
  const chooser=page.waitForEvent('filechooser')
  await insert.click()
  await (await chooser).setFiles({name:'clip.webm',mimeType:'video/webm',buffer:video})
  await expect.poll(()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes.some(node=>node.media==='video'))).toBe(true)
  const center=await page.evaluate(async()=>{
    const [slide]=await window.slidesApi.getRenderSlides()
    const node=slide.nodes.find(node=>node.media==='video')
    const stage=document.querySelector('.stage-rel')?.getBoundingClientRect()
    if(!node||!stage)return null
    return {x:stage.left+node.box.centerX*stage.width/slide.widthPx,
      y:stage.top+node.box.centerY*stage.height/slide.heightPx}
  })
  assert.ok(center)
  await page.mouse.dblclick(center.x,center.y)
  const editorVideo=page.locator('.stage-rel video')
  await expect(editorVideo).toHaveAttribute('src',/^blob:/)
  await expect.poll(()=>editorVideo.evaluate(el=>el.currentTime)).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(editorVideo).toHaveCount(0)

  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  const showVideo=page.locator('.slideshow video')
  await expect(showVideo).toHaveAttribute('src',/^blob:/)
  await showVideo.click()
  await expect.poll(()=>showVideo.evaluate(el=>el.currentTime)).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.slideshow')).toHaveCount(0)

  const audio=Buffer.alloc(44+1600)
  audio.write('RIFF',0);audio.writeUInt32LE(audio.length-8,4);audio.write('WAVEfmt ',8)
  audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22)
  audio.writeUInt32LE(8000,24);audio.writeUInt32LE(16000,28);audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34)
  audio.write('data',36);audio.writeUInt32LE(audio.length-44,40)
  for(let i=0;i<800;i++)audio.writeInt16LE(Math.round(Math.sin(i/8)*4000),44+i*2)
  await page.locator('.stage-rel').evaluate((stage,bytes)=>{
    const transfer=new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(bytes)],'note.wav',{type:'audio/wav'}))
    const rect=stage.getBoundingClientRect()
    stage.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:rect.left+rect.width/4,clientY:rect.top+rect.height/4}))
  },[...audio])
  const mediaKinds=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes.map(node=>node.media).filter(Boolean).sort())
  await expect.poll(mediaKinds).toEqual(['audio','video'])
  await page.locator('button.qa-btn[aria-label^="Undo"]').click()
  await expect.poll(mediaKinds).toEqual(['video'])
  await page.locator('button.qa-btn[aria-label^="Redo"]').click()
  await expect.poll(mediaKinds).toEqual(['audio','video'])
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.deepEqual(await zip.file(/^ppt\/media\/.*\.webm$/)[0]?.async('nodebuffer'),video)
  assert.deepEqual(await zip.file(/^ppt\/media\/.*\.wav$/)[0]?.async('nodebuffer'),audio)
  await openDeck(f,file.fileId,'light')
  await expect.poll(mediaKinds).toEqual(['audio','video'])
})

test('Web migrates legacy custom shows through duplicate names and rename',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 await f.preferences.update(f.alice.token,{theme:'light'})
 const bytes=await readFile(deckFixture),name='Same display name.pptx'
 const first=(await importFile(f,f.alice.token,bytes,name)).file
 const second=(await importFile(f,f.alice.token,bytes,name)).file
 assert.notEqual(first.fileId,second.fileId)
 assert.equal(first.name,second.name)
 const openShows=async()=>{
  const button=page.getByRole('button',{name:'Custom Slide Show',exact:true})
  if(!await button.isVisible())await page.getByText('Slide Show',{exact:true}).first().click()
  await button.click()
  return page.getByRole('dialog',{name:'Custom Shows'})
 }
 await openDeck(f,first.fileId,'light')
 const legacyKey='ai-slides-custom-shows:workspace:'+first.fileId
 await page.evaluate(key=>localStorage.setItem(key,JSON.stringify([
  {id:'legacy',name:'First deck only',slideIndices:[0]},
 ])),legacyKey)
 const one=await openShows()
 await expect(one.getByRole('option',{name:/First deck only/})).toBeVisible()
 await one.getByPlaceholder('Custom show name').fill('Migrated deck show')
 await one.getByRole('button',{name:'Close',exact:true}).click()
 await expect(one).toHaveCount(0)
 assert.ok(await page.evaluate(key=>localStorage.getItem(key),legacyKey))
 await page.locator('.thumb').nth(1).click({button:'right'})
 await page.getByText('New Slide',{exact:true}).click()
 await expect(page.locator('.thumb')).toHaveCount(3)
 await page.locator('button.qa-btn[aria-label^="Undo"]').click()
 await expect(page.locator('.thumb')).toHaveCount(2)
 const afterUndo=await openShows()
 await expect(afterUndo.getByRole('option',{name:/Migrated deck show/})).toBeVisible()
 await expect(afterUndo.getByRole('option',{name:/First deck only/})).toHaveCount(0)
 await afterUndo.getByRole('button',{name:'Close',exact:true}).click()
 await expect(afterUndo).toHaveCount(0)
 await page.keyboard.press('Control+s')
 await expect(page.locator('.status-msg')).toContainText('Saved')
 assert.equal(await page.evaluate(key=>localStorage.getItem(key),legacyKey),null)

 await openDeck(f,second.fileId,'light')
 const two=await openShows()
 await expect(two.getByText('No custom shows yet')).toBeVisible()

 await f.files.renameFile(f.alice.token,first.fileId,'Renamed slides.pptx')
 await openDeck(f,first.fileId,'light')
 const reopened=await openShows()
 await expect(reopened.getByRole('option',{name:/Migrated deck show/})).toBeVisible()
 await expect(reopened.getByRole('option',{name:/Second deck only/})).toHaveCount(0)
 await expect(reopened.getByRole('checkbox',{name:'Slide 1',exact:true})).toBeChecked()
})

test('Web edits repeated slide occurrences and plays the saved custom order',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Repeated slides.pptx')
  const openShows=async()=>{
    await page.getByText('Slide Show',{exact:true}).first().click()
    await page.getByRole('button',{name:'Custom Slide Show',exact:true}).click()
    return page.getByRole('dialog',{name:'Custom Shows'})
  }
  await openDeck(f,file.fileId,'light')
  const dialog=await openShows()
  await dialog.getByRole('button',{name:'New',exact:true}).click()
  await dialog.getByPlaceholder('Custom show name').fill('Opening reprise')
  for(const name of ['Slide 1','Slide 2']) await dialog.getByRole('checkbox',{name,exact:true}).check()
  const rows=dialog.locator('.csd-order-item')
  await rows.nth(0).getByRole('button',{name:'Duplicate Slide',exact:true}).click({timeout:5000})
  await rows.nth(1).getByRole('button',{name:'Move Down',exact:true}).click()
  await rows.nth(2).getByRole('button',{name:'Duplicate Slide',exact:true}).click()
  await rows.nth(2).getByRole('button',{name:'Remove',exact:true}).click()
  const labels=['1. Slide 1','2. Slide 2','3. Slide 1']
  await expect(rows.locator('> span:first-child')).toHaveText(labels)
  await dialog.getByRole('button',{name:'Close',exact:true}).click()
  await expect(dialog).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async()=>(await f.files.openFile(f.alice.token,file.fileId)).file.revision).not.toBe(file.revision)
  await openDeck(f,file.fileId,'light')
  const reopened=await openShows()
  await expect(reopened.locator('.csd-order-item > span:first-child')).toHaveText(labels)
  await reopened.getByRole('button',{name:'Show',exact:true}).click()
  const counter=page.locator('.ss-counter')
  await expect(counter).toHaveText('1 / 3')
  for(const pos of [2,3]){
    await page.keyboard.press('ArrowRight')
    await expect(counter).toHaveText(pos+' / 3')
  }
  await page.locator('.slideshow').click({button:'right'})
  await page.getByText('See All Slides',{exact:true}).click()
  await expect(page.locator('.ss-grid-num')).toHaveText(['1','2','1'])
  await expect(page.locator('.ss-grid-item').nth(2)).toHaveClass(/ss-grid-cur/)
  const items=page.locator('.ss-grid-item')
  await expect(items.nth(2)).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(counter).toHaveText('1 / 3')
  await page.keyboard.press('2')
  await page.keyboard.press('Enter')
  await expect(counter).toHaveText('2 / 3')
  await page.keyboard.press('g')
  await expect(items.nth(1)).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(items).toHaveCount(0)
  await expect(counter).toHaveText('2 / 3')
})

test('Web custom shows round-trip in PPTX and keep the intended slides after reordering',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 await f.preferences.update(f.alice.token,{theme:'light'})
 const path='ppt/presentation.xml'
 const zip=await JSZip.loadAsync(await readFile(deckFixture))
 zip.file(path,(await zip.file(path).async('string')).replace('</p:presentation>',
  '<p:custShowLst><p:custShow name="Imported reverse order" id="1"><p:sldLst><!-- old order: <p:sld r:id="rId2"/> --><p:sld r:id="rId3"/><p:sld r:id="rId2"/></p:sldLst></p:custShow></p:custShowLst></p:presentation>'))
 const {file}=await importFile(f,f.alice.token,await zip.generateAsync({type:'nodebuffer'}),'Custom show links.pptx')
 const showDialog=async()=>{
  await page.getByText('Slide Show',{exact:true}).first().click()
  await page.getByRole('button',{name:'Custom Slide Show',exact:true}).click()
  return page.getByRole('dialog',{name:'Custom Shows'})
 }
 const getPaths=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides()).map(s=>s.partPath))
 await openDeck(f,file.fileId,'light')
 const initial=await getPaths()
 const dialog=await showDialog()
 await expect(dialog.getByRole('option',{name:/Imported reverse order/})).toBeVisible()
 await expect(dialog.locator('.csd-order-item > span:first-child')).toHaveText(['1. Slide 2','2. Slide 1'])
 await dialog.getByRole('button',{name:'New',exact:true}).click()
 await dialog.getByPlaceholder('Custom show name').fill('Second slide only')
 await dialog.getByRole('checkbox',{name:'Slide 2',exact:true}).check()
 await dialog.getByRole('button',{name:'Close',exact:true}).click()
 await expect(dialog).toHaveCount(0)
 await page.evaluate(async()=>{
  await window.slidesApi.moveSlides({slideIndexes:[1],insertAt:0,fitWidthPx:960})
  if(!(await window.slidesApi.save()).ok)throw Error('Could not save reordered deck')
 })
 const current=(await f.files.openFile(f.alice.token,file.fileId)).file
 const saved=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,current.revision))
 const xml=await saved.file(path).async('string')
 assert.ok(xml.includes('<!-- old order: <p:sld r:id="rId2"/> -->'))
 assert.match(xml,/<p:custShow name="Imported reverse order"/)
 assert.match(xml,/<p:custShow name="Second slide only"/)
 await page.evaluate(()=>localStorage.clear())
 await openDeck(f,file.fileId,'light')
 assert.deepEqual(await getPaths(),initial.toReversed())
 const reopened=await showDialog()
 await reopened.getByRole('option',{name:/Second slide only/}).click()
 await expect(reopened.getByRole('checkbox',{name:'Slide 1',exact:true})).toBeChecked()
 await expect(reopened.getByRole('checkbox',{name:'Slide 2',exact:true})).not.toBeChecked()
})

test('Web reference lines stay with the workspace file through duplicate names and rename',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 await f.preferences.update(f.alice.token,{theme:'light'})
 const bytes=await readFile(deckFixture),name='Same guide name.pptx'
 const first=(await importFile(f,f.alice.token,bytes,name)).file
 const second=(await importFile(f,f.alice.token,bytes,name)).file
 assert.notEqual(first.fileId,second.fileId)
 const reveal=async()=>{
  await page.getByText('View',{exact:true}).first().click()
  const guide=page.locator('.guide-draggable.guide-v').first()
  if(!await guide.isVisible())await page.getByRole('button',{name:'Guides',exact:true}).click()
  await expect(guide).toBeVisible()
  return guide
 }
 await openDeck(f,first.fileId,'light')
 const a=await reveal()
 await expect(a).toHaveAttribute('style',/left: 50%/)
 const rect=await a.boundingBox()
 assert.ok(rect)
 const x=rect.x+rect.width/2,y=rect.y+rect.height*.25
 await page.mouse.move(x,y)
 await page.mouse.down()
 await page.mouse.move(x+70,y,{steps:7})
 await page.mouse.up()
 await expect(a).not.toHaveAttribute('style',/left: 50%/)
 const position=await a.getAttribute('style')
 await openDeck(f,second.fileId,'light')
 const b=await reveal()
 await expect(b).toHaveAttribute('style',/left: 50%/)
 await f.files.renameFile(f.alice.token,first.fileId,'Renamed guides.pptx')
 await openDeck(f,first.fileId,'light')
 await expect(await reveal()).toHaveAttribute('style',position)
})

test('Web shows speaker notes from a read-only presentation without offering note editing',{timeout:90000},async t=>{
 const f=await fixture(t),{page}=f
 const {openPptx,savePptx,setSlideNotes,getSlideNotes}=await import('@genoffice/pptx-engine')
 // Exercise the protected package path. Its signature marker remains present
 // after the synthetic note is added by the fixture, so the Web host opens it read-only.
 const bytes=await readFile(new URL('../fixtures/signed-office/hello-world-signed.pptx',import.meta.url))
 const source=await openPptx(bytes)
 const notes='Existing notes on an immutable test presentation'
 assert.equal(setSlideNotes(source,0,notes),true)
 const payload=await savePptx(source),reloaded=await openPptx(payload)
 assert.equal(getSlideNotes(reloaded.archive,reloaded.deck.slides[0].path),notes)
 const {file}=await importFile(f,f.alice.token,Buffer.from(payload),'Readonly notes.pptx')
 assert.equal((await f.files.openFile(f.alice.token,file.fileId)).officeSignatureProtected,true)
 await page.goto(f.origin+'/native-pptx/?fileId='+file.fileId)
 await expect(page.locator('html')).toHaveAttribute('data-document-loading','ready',{timeout:45000})
 await expect(page.getByText('Signed file opened read only',{exact:true})).toBeVisible()
 const editor=page.locator('.notes-pane textarea')
 await expect(editor).toHaveValue(notes,{timeout:15000})
 await expect(editor).toHaveAttribute('readonly','')
 await page.getByText('Slide Show',{exact:true}).first().click()
 await page.getByRole('button',{name:'Presenter View',exact:true}).click()
 await expect(page.locator('.pv-notes')).toContainText(notes)
})

test('PPTX shows section edits in the thumbnail rail through history and reopen',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Section history.pptx')
  await openDeck(f,file.fileId,'light')
  const titles=page.locator('.section-header .section-name')
  const thumbnails=page.locator('.thumb')
  await expect(thumbnails).toHaveCount(2)
  await thumbnails.nth(1).click({button:'right'})
  await page.getByText('Add Section (before this slide)',{exact:true}).click()
  await expect(titles).toHaveText(['Default Section','Untitled Section'])

  const undo=page.getByRole('button',{name:'Undo',exact:true})
  const redo=page.getByRole('button',{name:'Redo',exact:true})
  await undo.click()
  await expect(titles).toHaveCount(0)
  await redo.click()
  await expect(titles).toHaveText(['Default Section','Untitled Section'])

  await page.locator('.section-header').nth(1).click({button:'right'})
  await page.getByText('Move Section Up',{exact:true}).click()
  await expect(titles).toHaveText(['Untitled Section','Default Section'])
  await page.locator('.section-header').first().click({button:'right'})
  await page.getByText('Remove Section & Slides',{exact:true}).click()
  await expect(thumbnails).toHaveCount(1)
  await expect(titles).toHaveText(['Default Section'])
  await undo.click()
  await expect(thumbnails).toHaveCount(2)
  await expect(titles).toHaveText(['Untitled Section','Default Section'])

  assert.equal((await page.evaluate(()=>window.slidesApi.save())).ok,true)
  await openDeck(f,file.fileId,'light')
  await expect(titles).toHaveText(['Untitled Section','Default Section'])
})

test('PPTX copies whole slides across browser tabs and respects external clipboard replacement',{timeout:110000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const bytes=await readFile(deckFixture)
  const source=(await importFile(f,f.alice.token,bytes,'Clipboard source.pptx')).file
  const target=(await importFile(f,f.alice.token,bytes,'Clipboard target.pptx')).file
  await openDeck(f,source.fileId,'light')
  const destination=await page.context().newPage()
  await openDeck({...f,page:destination},target.fileId,'light')
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})

  await page.bringToFront()
  await page.locator('.thumb').first().click({button:'right'})
  await page.getByText('Copy Slide',{exact:true}).click()
  await expect.poll(()=>page.evaluate(async()=> (await navigator.clipboard.read()).flatMap(item=>item.types)))
    .toContain('web application/x-dyoffice-slide-reference')

  await destination.bringToFront()
  assert.deepEqual(await destination.evaluate(()=>window.slidesApi.clipboardExternal()),{kind:'slide'})
  const thumbnails=destination.locator('.thumb')
  await thumbnails.first().click({button:'right'})
  const paste=destination.getByText('Paste Slide',{exact:true})
  await expect(paste).toBeEnabled()
  await paste.click()
  await expect(thumbnails).toHaveCount(3)

  await destination.evaluate(()=>navigator.clipboard.writeText('External clipboard text'))
  await thumbnails.first().click({button:'right'})
  await expect(paste).toBeDisabled()
  assert.deepEqual(await destination.evaluate(()=>window.slidesApi.clipboardExternal()),{kind:'text',text:'External clipboard text'})
  assert.equal(await destination.evaluate(()=>window.slidesApi.pasteSlide({afterIndex:0,fitWidthPx:960})),null)
  await expect(thumbnails).toHaveCount(3)
})

test('PPTX pastes a copied object as an editable shape across browser tabs',{timeout:110000},async t=>{
  const f=await fixture(t),{page,origin}=f
  await f.preferences.update(f.alice.token,{theme:'light'})
  const bytes=await readFile(deckFixture)
  const source=(await importFile(f,f.alice.token,bytes,'Object source.pptx')).file
  const target=(await importFile(f,f.alice.token,bytes,'Object target.pptx')).file
  await openDeck(f,source.fileId,'light')
  const destination=await page.context().newPage()
  await openDeck({...f,page:destination},target.fileId,'light')
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin})

  const label='Editable clipboard shape'
  const png=PNG.sync.write({width:1,height:1,data:Buffer.from([255,0,0,255])}).toString('base64')
  await page.bringToFront()
  assert.equal(await page.evaluate(async ({label,png})=>{
    const {sourceId}=await window.slidesApi.addElement({slideIndex:0,kind:'textbox',xPx:90,yPx:90,wPx:225,hPx:70,fitWidthPx:960,text:label})
    const clipboardToken=crypto.randomUUID()
    return await window.slidesApi.copyElements({slideIndex:0,sourceIds:[sourceId],clipboardToken})===1
      && await window.slidesApi.copyElementsImage(clipboardToken,png)
  },{label,png}),true)

  await destination.bringToFront()
  const formats=await destination.evaluate(async()=> (await navigator.clipboard.read()).flatMap(item=>item.types))
  assert.ok(formats.includes('web application/x-dyoffice-slide-reference'))
  assert.ok(formats.includes('image/png'))
  await destination.locator('.thumb').first().click()
  await destination.keyboard.press('Control+v')
  await expect.poll(()=>destination.evaluate(async text=>{
    const [first]=await window.slidesApi.getRenderSlides()
    return first.nodes.some(node=>node.text?.lines.flatMap(line=>line.runs.map(run=>run.text)).join('')===text)
  },label)).toBe(true)

  const pictureCount=()=>destination.evaluate(async()=>{
    const [first]=await window.slidesApi.getRenderSlides()
    return first.nodes.filter(node=>node.type==='picture').length
  })
  const before=await pictureCount()
  // The system clipboard can outlive the server-side editable bundle.
  await destination.route('**/slides/clipboard-paste',route=>route.fulfill({json:null,contentType:'application/json'}))
  await destination.keyboard.press('Control+v')
  await expect.poll(pictureCount).toBe(before+1)
})

test('Ctrl+S names an untitled presentation from the first slide once', {timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  const bytes=await readFile(new URL('../../../shell/build/shell-new/blank.pptx',import.meta.url))
  const upload=await f.files.stageUpload(f.alice.token,{name:'未命名.pptx',size:bytes.length,autoName:true})
  await f.files.receiveUpload(f.alice.token,upload.uploadId,bytes)
  const {file}=await f.files.finishUpload(f.alice.token,upload.uploadId)
  await page.goto(f.origin+'/native-pptx/?fileId='+file.fileId)
  await expect(page.locator('.app-main')).toBeVisible({timeout:45000})
  await expect.poll(()=>page.evaluate(async()=>(await window.slidesApi?.getRenderSlides())?.length??0),{timeout:30000}).toBeGreaterThan(0)
  const title='季度工作回顾'
  const added=await page.evaluate(text=>window.slidesApi.addElement({slideIndex:0,kind:'textbox',xPx:40,yPx:40,wPx:360,hPx:60,fitWidthPx:960,text}),title)
  assert.ok(added?.sourceId)
  const save=async()=>{
    const [commit]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v1/files/'+file.fileId+'/commits',{timeout:15000}),page.keyboard.press('Control+s')])
    assert.ok(commit.ok(),'commit status '+commit.status())
  }
  await save()
  const name=async()=>(await f.files.openFile(f.alice.token,file.fileId)).name
  await expect.poll(name,{timeout:10000}).toBe(title+'.pptx')
  await expect(page.locator('.qa-btn.qa-name-with-ai')).toHaveCount(0)
  const next=await page.evaluate(()=>window.slidesApi.addElement({slideIndex:0,kind:'textbox',xPx:40,yPx:140,wPx:360,hPx:60,fitWidthPx:960,text:'补充说明'}))
  assert.ok(next?.sourceId)
  await save()
  assert.equal(await name(),title+'.pptx')
})

test('Web screen recording embeds the chosen capture and handles a cancelled picker',{timeout:90000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  await page.addInitScript(()=>{
    window.cancelCapture=true;window.screenCaptureFrames=0
    if(!navigator.mediaDevices)return
    navigator.mediaDevices.getDisplayMedia=async()=>{
      if(window.cancelCapture)throw new DOMException('Selection cancelled','NotAllowedError')
      const canvas=document.createElement('canvas')
      canvas.width=96;canvas.height=64
      const ctx=canvas.getContext('2d'),stream=canvas.captureStream(20)
      const track=stream.getVideoTracks()[0]
      window.screenCaptureTrack=track
      let frame=0
      const paint=()=>{ctx.fillStyle=(window.screenCaptureFrames=++frame)%2?'#154582':'#bf4221';ctx.fillRect(0,0,96,64)}
      paint()
      const timer=setInterval(()=>{if(track.readyState==='ended')clearInterval(timer);else paint()},50)
      return stream
    }
  })
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'recorded-screen.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'Insert',exact:true}).click()
  const start=page.getByRole('button',{name:'Screen Recording',exact:true})
  const stop=page.getByRole('button',{name:'Stop Recording',exact:true})
  await expect(start).toBeEnabled()
  await start.click()
  await expect(page.locator('.status-msg')).toContainText('Screen recording unavailable')
  assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),false)
  await page.evaluate(()=>{window.cancelCapture=false})
  await start.click()
  await expect(stop).toBeVisible()
  assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),false)
  await expect.poll(()=>page.evaluate(()=>window.screenCaptureTrack?.readyState)).toBe('live')
  await page.waitForFunction(()=>window.screenCaptureFrames>=5)
  await page.locator('.thumb').nth(1).click()
  await stop.click()
  await expect(page.locator('.status-msg')).toContainText('Screen recording inserted')
  assert.equal(await page.evaluate(()=>window.screenCaptureTrack.readyState),'ended')
  assert.equal(await page.evaluate(()=>window.dyofficeEditorCanSleep()),true)
  const hasVideo=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes.some(node=>node.media==='video'))
  await expect.poll(hasVideo).toBe(true)
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.equal(zip.file(/^ppt\/media\/.*\.webm$/).length,1)
  await openDeck(f,file.fileId,'light')
  await expect.poll(hasVideo).toBe(true)
  await page.getByRole('button',{name:'Slide Show',exact:true}).click()
  await page.getByRole('button',{name:'From Beginning',exact:true}).click()
  const player=page.locator('.slideshow video')
  await expect(player).toHaveAttribute('src',/^blob:/)
  await player.click()
  await expect.poll(()=>player.evaluate(video=>video.currentTime)).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
})

test('PPTX Save As streams a playable MP4 to a chosen file and discards cancelled replacements',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  const source=await readFile(deckFixture)
  const {file}=await importFile(f,f.alice.token,source,'Disk export.pptx')
  // Headless Chromium cannot operate the OS picker. Return a real browser file handle.
  await page.addInitScript(()=>{
    window.showSaveFilePicker=async options=>{
      window.pickerOptions=options
      window.pickerActivated=navigator.userActivation.isActive
      const root=await navigator.storage.getDirectory()
      const handle=await root.getFileHandle('My presentation.mp4',{create:true})
      if(!window.holdWritable)return handle
      return {name:handle.name,async createWritable(){
        const stream=await handle.createWritable()
        await new Promise(resolve=>{window.continueOpen=resolve})
        return stream
      }}
    }
  })
  await f.preferences.update(f.alice.token,{theme:'light'})
  await openDeck(f,file.fileId,'light')
  const dialog=page.locator('.export-video-dialog')
  const saveAs=async()=>{
    await page.locator('.ribbon-tab-file').click()
    await page.getByRole('button',{name:'Export as Video (MP4)…',exact:true}).click()
    await dialog.getByLabel('Resolution').selectOption('720')
    await dialog.getByLabel('Seconds spent on each slide').fill('1')
    await dialog.getByRole('button',{name:'Save As…',exact:true}).click()
  }
  const downloads=[]
  page.on('download',value=>downloads.push(value.suggestedFilename()))
  await saveAs()
  await expect(dialog).toHaveCount(0,{timeout:45000})
  await expect(page.locator('.status-msg')).toContainText('My presentation.mp4')
  const result=await page.evaluate(async()=>{
    const root=await navigator.storage.getDirectory()
    const handle=await root.getFileHandle('My presentation.mp4')
    const file=await handle.getFile()
    const video=document.createElement('video')
    const url=URL.createObjectURL(file)
    try{
      const loaded=new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=()=>reject(Error('MP4 playback failed'))})
      video.src=url
      await loaded
      return {width:video.videoWidth,height:video.videoHeight,duration:video.duration,
        signature:await file.slice(4,8).text(),digest:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))),
        suggested:window.pickerOptions.suggestedName,activated:window.pickerActivated}
    }finally{URL.revokeObjectURL(url)}
  })
  assert.equal(result.suggested,'Disk export.mp4')
  assert.equal(result.activated,true)
  assert.equal(result.signature,'ftyp')
  assert.equal(result.height,720)
  assert.ok(result.width>0 && result.duration>0)
  await page.evaluate(()=>{window.holdWritable=true})
  await saveAs()
  await expect.poll(()=>page.evaluate(()=>typeof window.continueOpen)).toBe('function')
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
  await page.evaluate(()=>window.continueOpen())
  await expect(dialog).toHaveCount(0)
  const digest=await page.evaluate(async()=>{
    const root=await navigator.storage.getDirectory()
    const file=await (await root.getFileHandle('My presentation.mp4')).getFile()
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())))
  })
  assert.deepEqual(digest,result.digest)

  // Append an MP4 free-space box before the encoder commits, then patch its size.
  await page.evaluate(()=>{
    window.holdWritable=false
    const api=window.slidesApi,write=api.videoFileWrite,close=api.videoFileClose
    let size=0
    api.videoFileWrite=async op=>{
      await write(op)
      size=Math.max(size,op.position+op.data.length)
    }
    api.videoFileClose=async(id,discard)=>{
      if(!discard){
        const box=Uint8Array.of(0,0,0,0,102,114,101,101) // free
        await write({id,position:size,data:box})
        const end=129*1024*1024,block=new Uint8Array(1024*1024)
        for(let position=size+box.length;position<end;position+=block.length){
          await write({id,position,data:block.subarray(0,Math.min(block.length,end-position))})
        }
        new DataView(box.buffer).setUint32(0,end-size)
        await write({id,position:size,data:box})
        window.freeBoxOffset=size
      }
      return close(id,discard)
    }
  })
  await saveAs()
  await expect(dialog).toHaveCount(0,{timeout:45000})
  const large=await page.evaluate(async()=>{
    const root=await navigator.storage.getDirectory()
    const file=await (await root.getFileHandle('My presentation.mp4')).getFile()
    const offset=window.freeBoxOffset
    const header=new DataView(await file.slice(offset,offset+4).arrayBuffer())
    const url=URL.createObjectURL(file),video=document.createElement('video')
    try{
      const loaded=new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=()=>reject(Error('Large MP4 playback failed'))})
      video.src=url
      await loaded
      return {size:file.size,paddedEnd:offset+header.getUint32(0),duration:video.duration}
    }finally{URL.revokeObjectURL(url)}
  })
  assert.equal(large.size,129*1024*1024)
  assert.equal(large.paddedEnd,large.size)
  assert.equal(large.duration,result.duration)
  assert.deepEqual(downloads,[])
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),source)
})

test('PPTX exports a playable MP4 from the visible slides of the current Web draft',{timeout:120000},async t=>{
  const f=await fixture(t),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const archive=await JSZip.loadAsync(await readFile(deckFixture))
  const hidden='ppt/slides/slide2.xml'
  archive.file(hidden,(await archive.file(hidden).async('string')).replace(/<p:sld(?=\s)/,'<p:sld show="0"'))
  const original=await archive.generateAsync({type:'nodebuffer'})
  const videoStem='CON.'+'Q'.repeat(200)
  const {file}=await importFile(f,f.alice.token,original,videoStem+'.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'Design',exact:true}).click()
  await page.getByRole('button',{name:'Slide Size',exact:true}).click()
  await page.getByRole('button',{name:'Standard (4:3)',exact:true}).click()
  await expect.poll(()=>page.evaluate(()=>window.slidesApi.getSlideSize())).toEqual({cx:9144000,cy:6858000})
  await page.locator('.ribbon-tab-file').click()
  const exportVideo=page.getByRole('button',{name:'Export as Video (MP4)…',exact:true})
  await expect(exportVideo).toBeEnabled()
  await exportVideo.click()
  const dialog=page.locator('.export-video-dialog')
  await dialog.getByLabel('Resolution').selectOption('720')
  await dialog.getByLabel('Seconds spent on each slide').fill('1')
  const [download]=await Promise.all([
    page.waitForEvent('download',{timeout:45000}),
    dialog.getByRole('button',{name:'Create Video',exact:true}).click(),
  ])
  assert.equal(download.suggestedFilename(),'_'+videoStem+'.mp4')
  const encoded=await readFile(await download.path())
  assert.equal(encoded.toString('ascii',4,8),'ftyp')
  const readVideo=bytes=>page.evaluate(base64=>new Promise((resolve,reject)=>{
    const video=document.createElement('video')
    const data=Uint8Array.from(atob(base64),c=>c.charCodeAt(0))
    const url=URL.createObjectURL(new Blob([data],{type:'video/mp4'}))
    video.onloadeddata=()=>{
      resolve({width:video.videoWidth,height:video.videoHeight,duration:video.duration})
      URL.revokeObjectURL(url)
    }
    video.onerror=()=>{URL.revokeObjectURL(url);reject(Error(video.error?.message||'MP4 playback failed'))}
    video.preload='auto'
    video.src=url
  }),bytes.toString('base64'))
  const metadata=await readVideo(encoded)
  assert.equal(metadata.width,960)
  assert.equal(metadata.height,720)
  assert.ok(metadata.duration>=0.95&&metadata.duration<1.2,JSON.stringify(metadata))
  assert.equal(await page.evaluate(()=>window.slidesApi.isDirty()),true)
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)

  // The options dialog and the encoder both read the current rehearsal settings.
  assert.ok(await page.evaluate(()=>window.slidesApi.setAdvanceTimes({times:[{slideIndex:0,ms:1800},{slideIndex:1,ms:9000}]})))
  let rejectedTimingReads=0
  await page.route('**/slides/slide-info',route=>{
    rejectedTimingReads++
    return route.fulfill({status:503,body:''})
  },{times:1})
  await page.locator('.ribbon-tab-file').click()
  await exportVideo.click()
  await dialog.getByLabel('Resolution').selectOption('720')
  await dialog.getByLabel('Seconds spent on each slide').fill('1')
  const [timed]=await Promise.all([
    page.waitForEvent('download',{timeout:45000}),
    dialog.getByRole('button',{name:'Create Video',exact:true}).click(),
  ])
  assert.equal(rejectedTimingReads,1)
  const timedVideo=await readVideo(await readFile(await timed.path()))
  assert.ok(Math.abs(timedVideo.duration-1.8)<0.08,'recorded 1.8 s, exported '+timedVideo.duration+' s')

  assert.ok(await page.evaluate(()=>window.slidesApi.setAdvanceTimes({times:[{slideIndex:0,ms:null}]})))
  const failedDownloads=[]
  const onDownload=file=>failedDownloads.push(file)
  page.on('download',onDownload)
  let unavailableReads=0
  const failTiming=route=>{unavailableReads++;return route.fulfill({status:503,body:''})}
  await page.route('**/slides/slide-info',failTiming)
  await page.locator('.ribbon-tab-file').click()
  await exportVideo.click()
  await dialog.getByRole('button',{name:'Create Video',exact:true}).click()
  await expect(page.locator('.status-msg')).toContainText('Video export failed')
  assert.ok(unavailableReads>=2,'export must recheck the unavailable timing')
  assert.deepEqual(failedDownloads,[])
  page.off('download',onDownload)
  await page.unroute('**/slides/slide-info',failTiming)

  await page.locator('.ribbon-tab-file').click()
  await exportVideo.click()
  await expect(dialog.getByRole('button',{name:'Create Video',exact:true})).toBeEnabled()
  await expect(dialog.getByRole('checkbox',{name:/Use recorded timings/})).toBeDisabled()
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click()

  const wav=Buffer.alloc(44+1600)
  wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8)
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22)
  wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34)
  wav.write('data',36);wav.writeUInt32LE(1600,40)
  for(let i=0;i<800;i++)wav.writeInt16LE(Math.round(Math.sin(i/8)*4000),44+i*2)
  await page.evaluate(wavBase64=>window.slidesApi.saveRecording({slides:[{slideIndex:0,wavBase64,durationMs:100,advanceMs:1000}]}),wav.toString('base64'))
  const aac=await page.evaluate(async()=>typeof AudioEncoder==='function'&&(await AudioEncoder.isConfigSupported({codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:1,bitrate:96000})).supported)
  await page.locator('.ribbon-tab-file').click()
  await exportVideo.click()
  await dialog.getByLabel('Resolution').selectOption('720')
  await expect(dialog.getByRole('checkbox',{name:/Use recorded timings/})).toBeChecked()
  const create=dialog.getByRole('button',{name:'Create Video',exact:true})
  if(aac){
    const [withNarration]=await Promise.all([page.waitForEvent('download',{timeout:45000}),create.click()])
    assert.ok((await readFile(await withNarration.path())).includes(Buffer.from('soun')))
  }else{
    const stray=[]
    page.on('download',value=>stray.push(value))
    await create.click()
    await expect(page.locator('.status-msg')).toContainText('cannot encode AAC narration')
    await expect(dialog).toHaveCount(0)
    assert.equal(stray.length,0)
  }
  assert.equal((await f.files.openFile(f.alice.token,file.fileId)).file.revision,file.revision)
  assert.deepEqual(await f.files.readFile(f.alice.token,file.fileId,file.revision),original)
})

test('Web inserts and turns a real GLB model and preserves it after saving',{timeout:90000},async t=>{
  const f=await fixture(t,['--use-angle=swiftshader','--enable-unsafe-swiftshader']),{page}=f
  await f.preferences.update(f.alice.token,{theme:'light',autoSave:false})
  const positions=Buffer.alloc(36)
  ;[-1,-1,0,1,-1,0,0,1,0].forEach((value,index)=>positions.writeFloatLE(value,index*4))
  const model={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0}}]}],buffers:[{
      byteLength:positions.length,uri:'data:application/octet-stream;base64,'+positions.toString('base64'),
    }],
    bufferViews:[{buffer:0,byteLength:positions.length}],
    accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[-1,-1,0],max:[1,1,0]}]}
  function glb(content){
    const json=Buffer.from(JSON.stringify(content))
    const jsonSize=Math.ceil(json.length/4)*4
    const output=Buffer.alloc(20+jsonSize,0x20)
    output.writeUInt32LE(0x46546c67,0);output.writeUInt32LE(2,4);output.writeUInt32LE(output.length,8)
    output.writeUInt32LE(jsonSize,12);output.writeUInt32LE(0x4e4f534a,16);json.copy(output,20)
    return output
  }
  const bytes=glb(model)
  const {file}=await importFile(f,f.alice.token,await readFile(deckFixture),'Model demo.pptx')
  await openDeck(f,file.fileId,'light')
  await page.getByRole('button',{name:'Insert',exact:true}).click()
  const insert=page.getByRole('button',{name:'3D Models',exact:true})
  await expect(insert).toBeEnabled()
  const acceptedExternalBuffer=await page.evaluate(async base64=>{
    const bytes=Uint8Array.from(atob(base64),character=>character.charCodeAt(0))
    try{await window.slidesApi.addModel3d({slideIndex:0,bytes,name:'external.glb',aspect:1,fitWidthPx:960});return true}
    catch{return false}
  },glb({...model,buffers:[{byteLength:positions.length,uri:'external.bin'}]}).toString('base64'))
  assert.equal(acceptedExternalBuffer,false)
  const chosen=page.waitForEvent('filechooser')
  await insert.click()
  await (await chosen).setFiles({name:'triangle.glb',mimeType:'model/gltf-binary',buffer:bytes})
  const getModel=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes.find(node=>node.model3d)?.model3d??null)
  const getPoster=()=>page.evaluate(async()=> (await window.slidesApi.getRenderSlides())[0].nodes.find(node=>node.model3d)?.dataUrl??'')
  await expect.poll(getModel,{timeout:15000}).toEqual({ax:0,ay:0,az:0})
  const originalPoster=await getPoster()
  assert.match(originalPoster,/^data:image\/png;base64,/)
  const handle=page.getByRole('button',{name:'Drag to turn the 3D model',exact:true})
  await expect(handle).toBeVisible()
  const box=await handle.boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2)
  await page.mouse.down()
  await page.mouse.move(box.x+box.width/2+36,box.y+box.height/2+16,{steps:6})
  await page.mouse.up()
  await expect.poll(async()=>Math.abs((await getModel())?.ay??0)).toBeGreaterThan(0)
  await expect.poll(getPoster).not.toBe(originalPoster)
  const rotation=await getModel()
  const turnedPoster=await getPoster()
  assert.match(turnedPoster,/^data:image\/png;base64,/)
  await page.keyboard.press('ControlOrMeta+s')
  const revision=async()=> (await f.files.openFile(f.alice.token,file.fileId)).file.revision
  await expect.poll(revision).not.toBe(file.revision)
  const zip=await JSZip.loadAsync(await f.files.readFile(f.alice.token,file.fileId,await revision()))
  assert.deepEqual(await zip.file(/^ppt\/media\/.*\.glb$/)[0]?.async('nodebuffer'),bytes)
  assert.match(await zip.file('ppt/slides/slide1.xml').async('string'),/<am3d:rot[^>]* ay="-?\d+"/)
  await openDeck(f,file.fileId,'light')
  await expect.poll(getModel).toEqual(rotation)
  await expect.poll(getPoster).toBe(turnedPoster)
})
