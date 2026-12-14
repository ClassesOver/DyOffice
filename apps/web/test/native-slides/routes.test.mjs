import {createRequire} from 'node:module'
import {createApiShell} from '../../server/src/framework.ts'
import {registerSlidesRoutes} from '../../server/src/modules/slides/routes.ts'
import {createSlidesService} from '../../server/src/modules/slides/service.ts'
import {createSlidesSaveService} from '../../server/src/modules/slides/save.ts'
import {buildLocalApp} from '../../server/src/app.ts'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createHash, randomUUID} from 'node:crypto'
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import JSZip from 'jszip'
import {PNG} from 'pngjs'
import {fileFixture,importFile} from '../helpers/files.mjs'
import {restrictedOrigin} from '../helpers/restricted.mjs'
import {createCsrfService} from '../../server/src/modules/auth/csrf.ts'
import {createLeaseService} from '../../server/src/modules/leases/service.ts'
import {createRevisionService} from '../../server/src/modules/revisions/service.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'
import {createSlidesBridge} from '../../src/editors/slides-bridge.ts'
import {auditSlideLayout} from '@genoffice/pipelines/slides/layout-audit'
const bytes=()=>readFile(new URL('../fixtures/slides/acceptance.pptx',import.meta.url))
const mockSessionHeaders={cookie:'__Host-dyoffice-session='+'s'.repeat(43)}
const slidesHost={openSession(input,_signal){return openIsolatedPptxSession({fileId:input.fileId,revision:input.revision,bytes:input.bytes},{timeoutMs:60000,unsafeTestOnly:true})}}

async function nativeSlidesBridge(t,onChange,loadDeck=bytes,getPreferences=async()=>({language:'en'}),guest=false){
 const app=await createApiShell(),fileId=randomUUID(),revision=randomUUID(),editorId=randomUUID(),deck=await loadDeck()
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async()=>{}},revisions:{},host:slidesHost})
 t.after(async()=>{slides.closeAll();await app.close()})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const bridge=createSlidesBridge({getPreferences,getAccountName:async()=>'Reviewer Account',getState:()=>({revision:{revision},name:'deck.pptx',lease:{editorId,leaseEpoch:1}})},fileId,{language:'en'},{guest,onChange,fetchImpl:async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:'a'.repeat(43)})
  const res=await app.inject({method:init.method,url,headers:mockSessionHeaders,payload:JSON.parse(init.body)})
  return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})
 }})
 t.after(()=>bridge.dispose())
 return {bridge,app,fileId,revision,editorId}
}

test('Web applies one background to 101 slides in one undo step',async t=>{
 const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
 const deck=new PptxGenJS()
 for(let i=0;i<101;i++)deck.addSlide()
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t,undefined,()=>deck.write({outputType:'nodebuffer'}))
 const reads=[]
 app.addHook('preHandler',async req=>{
  if(req.url.endsWith('/slides/slides'))reads.push(req.body.indexes)
 })
 const {api}=bridge
 const opened=await api.openPptx(960)
 const order=opened.slides.map(slide=>slide.partPath)
 const background={kind:'solid',color:'#119955',fitWidthPx:960}
 const one=await api.editBackground({...background,color:'#AA3300',slideIndex:90})
 assert.deepEqual(one.slides.map(slide=>slide.partPath),[order[90]])
 const all=await api.editBackground({...background,slideIndex:-1})
 assert.deepEqual(all.order,order)
 assert.deepEqual(all.slides.map(slide=>slide.background.color.toUpperCase()),Array(101).fill(background.color))
 assert.deepEqual(reads,[[90],[],Array.from({length:101},(_,i)=>i)])
 const saved=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/export`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:2}})
 assert.equal(saved.statusCode,200)
 const zip=await JSZip.loadAsync(saved.rawPayload)
 for(const path of order)assert.match(await zip.file(path).async('string'),/<p:bg>[\s\S]*?val="119955"/)
 const undone=await api.undo()
 assert.equal(undone[90].background.color.toUpperCase(),'#AA3300')
 assert.deepEqual(undone[100].background,opened.slides[100].background)
})

test('Web replacement renders only matching pages and retains deck order after undo',async t=>{
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t)
 const reads=[]
 app.addHook('preHandler',async req=>{
  if(req.url.endsWith('/slides/slides'))reads.push(req.body.indexes)
 })
 const {api}=bridge
 const {slides}=await api.openPptx(960)
 const order=slides.map(slide=>slide.partPath)
 const added=await api.addElement({slideIndex:1,kind:'textbox',fitWidthPx:960,xPx:20,yPx:20,wPx:240,hPx:50,text:'Unique token · Unique token'})
 const result=await api.findReplace({find:'Unique token',replace:'已替换',matchCase:true})
 assert.deepEqual(reads,[[1]])
 assert.equal(result.count,2)
 assert.deepEqual(result.update.order,order)
 assert.deepEqual(result.update.slides.map(slide=>slide.partPath),[order[1]])
 const request=(indexes,generation)=>app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/slides`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation,indexes}})
 const read=await request([1],2)
 assert.equal(read.statusCode,200)
 assert.deepEqual(read.json().slides,result.update.slides)
 assert.deepEqual(read.json().order,order)
 await api.undo()
 assert.equal((await request([1],2)).statusCode,409)
 const restored=await request([1],3)
 const textOf=slide=>slide.nodes.find(n=>n.sourceId===added.sourceId).text.lines.flatMap(line=>line.runs.map(run=>run.text)).join('')
 assert.equal(textOf(restored.json().slides[0]),'Unique token · Unique token')
 assert.equal(textOf(result.update.slides[0]),'已替换 · 已替换')
 assert.equal((await request([slides.length],3)).statusCode,409)
 const hidden=await api.setSlidesHidden({slideIndexes:[0],hidden:true})
 assert.deepEqual(reads.at(-1),[0])
 assert.deepEqual(hidden.order,order)
 assert.deepEqual(hidden.slides.map(slide=>[slide.partPath,slide.hidden]),[[order[0],true]])

})

test('Web comments use the current workspace author without reopening the presentation',async t=>{
 let authorName='Alice',pendingRead
 const {bridge}=await nativeSlidesBridge(t,undefined,bytes,async()=>{
  if(pendingRead)await pendingRead.promise
  return {authorName}
 })
 const {api}=bridge
 await api.openPptx(960)
 const first=(await api.addComment({slideIndex:0,text:'Initial review'})).at(-1)
 assert.equal(first.author,'Alice')
 authorName='  张三  '
 const second=(await api.addComment({slideIndex:0,text:'第二次审阅'})).at(-1)
 assert.equal(second.author,'张三')
 assert.notEqual(second.authorId,first.authorId)
 const remaining=await api.deleteComment({slideIndex:0,authorId:first.authorId,idx:first.idx})
 assert.deepEqual(remaining.at(-1),second)
 await api.undo()
 assert.deepEqual((await api.getComments(0)).slice(-2),[first,second])
 authorName=' '
 assert.equal((await api.addComment({slideIndex:0,text:'Review'})).at(-1).author,'Reviewer Account')
 pendingRead=Promise.withResolvers()
 const stale=api.addComment({slideIndex:0,text:'Delayed review'})
 await api.moveSlide({fromIndex:0,toIndex:1})
 pendingRead.resolve()
 assert.equal(await stale,null)
 assert.ok(!(await api.getComments(0)).some(comment=>comment.text==='Delayed review'))
})

test('delegated slide comments use the DSH identity',async t=>{
 const {bridge}=await nativeSlidesBridge(t,undefined,bytes,async()=>{throw Error('Unexpected account preference read')},true)
 await bridge.api.openPptx(960)
 const comments=await bridge.api.addComment({slideIndex:0,text:'Delegated review'})
 assert.equal(comments.at(-1).author,'DSH')
})

test('Web preserves literal XML references in imported speaker notes across edit, export and undo',async t=>{
 const loadDeck=async()=>{
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS()
  deck.addSlide().addNotes('ENTITY_SAMPLE')
  const zip=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
  const path='ppt/notesSlides/notesSlide1.xml'
  const xml=await zip.file(path).async('string')
  zip.file(path,xml.replace('ENTITY_SAMPLE','&#38;lt; &#x26;amp; &amp;#60; &#x1F642;'))
  return zip.generateAsync({type:'nodebuffer'})
 }
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t,undefined,loadDeck)
 const {api}=bridge
 await api.openPptx(960)
 const original='&lt; &amp; &#60; 🙂'
 assert.equal(await api.getNotes(0),original)
 const edited=original+' 讲解'
 assert.equal(await api.setNotes({slideIndex:0,text:edited}),true)
 assert.equal(await api.getNotes(0),edited)
 const saved=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/export`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:1}})
 assert.equal(saved.statusCode,200)
 const reopened=await nativeSlidesBridge(t,undefined,()=>saved.rawPayload)
 await reopened.bridge.api.openPptx(960)
 assert.equal(await reopened.bridge.api.getNotes(0),edited)
 await api.undo()
 assert.equal(await api.getNotes(0),original)
})

test('Web theme changes refresh scheme colors, survive export and undo in one step',async t=>{
 const loadDeck=async()=>{
  const PptxGenJS=createRequire(import.meta.url)('pptxgenjs')
  const deck=new PptxGenJS()
  for(let i=0;i<2;i++)deck.addSlide().addShape('rect',{x:1,y:1,w:2,h:1,fill:{color:'ABCDEF'}})
  const zip=await JSZip.loadAsync(await deck.write({outputType:'nodebuffer'}))
  for(const path of ['ppt/slides/slide1.xml','ppt/slides/slide2.xml']){
   const xml=await zip.file(path).async('string')
   zip.file(path,xml.replace('<a:srgbClr val="ABCDEF"/>','<a:schemeClr val="accent1"/>'))
  }
  return zip.generateAsync({type:'nodebuffer'})
 }
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t,undefined,loadDeck)
 const {api}=bridge
 const colors=slides=>slides.map(slide=>slide.nodes.find(n=>n.type==='shape'&&!n.decoration).fill.color.toUpperCase())
 const original=await api.openPptx(960)
 const before=colors(original.slides)
 const theme={name:'Ocean',colors:{accent1:'#0066CC'},minorFont:'Georgia',fitWidthPx:960}
 const updated=await api.applyTheme(theme)
 assert.ok(Array.isArray(updated))
 assert.deepEqual(colors(updated),['#0066CC','#0066CC'])
 const saved=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/export`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:1}})
 assert.equal(saved.statusCode,200)
 const reopened=await nativeSlidesBridge(t,undefined,()=>saved.rawPayload)
 assert.deepEqual(colors((await reopened.bridge.api.openPptx(960)).slides),colors(updated))
 assert.equal((await api.openPptx(960)).defaultFont,'Georgia')
 assert.equal(await api.applyTheme(theme),null)
 assert.deepEqual(colors(await api.undo()),before)
 assert.equal((await api.openPptx(960)).defaultFont,original.defaultFont)
 assert.equal(await api.isDirty(),false)
 const invalid=await api.applyTheme({...theme,colors:{accent1:'invalid'}})
 assert.match(invalid.error,/accent1/)
 assert.deepEqual(colors(await api.redo()),colors(updated))
})

test('Web applies transitions and rehearsal timings without rendering the deck',async t=>{
 const {bridge,app}=await nativeSlidesBridge(t)
 const reads=[]
 app.addHook('preHandler',async req=>{
  if(req.url.endsWith('/slides/slides'))reads.push(req.body.indexes)
 })
 const {api}=bridge
 const {slides}=await api.openPptx(960)
 const before=await Promise.all(slides.map((_,i)=>api.getTransition(i)))
 assert.equal(await api.setTransition({slideIndex:-1,kind:'fade'}),true)
 assert.deepEqual(await Promise.all(slides.map((_,i)=>api.getTransition(i))),slides.map(()=>'fade'))
 assert.equal(await api.setAdvanceTimes({times:[{slideIndex:1,ms:2450},{slideIndex:slides.length,ms:400}]}),true)
 assert.equal((await api.getShowTiming(1)).advanceMs,2450)
 assert.deepEqual(reads,[[],[]])
 await api.undo()
 assert.notEqual((await api.getShowTiming(1)).advanceMs,2450)
 assert.equal(await api.getTransition(1),'fade')
 await api.undo()
 assert.deepEqual(await Promise.all(slides.map((_,i)=>api.getTransition(i))),before)
})

test('Web reports rejected presentation edits and preserves the last applied settings',async t=>{
 let changes=0
 const {bridge}=await nativeSlidesBridge(t,()=>{changes++})
 const {api}=bridge
 const {slides}=await api.openPptx(960)
 const sourceId=slides[0].nodes.find(node=>node.type==='text'&&!node.decoration).sourceId
 const item={sourceId,effect:'appear',trigger:'onClick',durationMs:0,delayMs:0}
 assert.equal(await api.setAnimations({slideIndex:0,items:[item]}),true)
 const animations=await api.getAnimations(0)
 assert.equal(animations.length,1)
 assert.equal(await api.setAdvanceTimes({times:[{slideIndex:0,ms:1250}]}),true)
 const previousChanges=changes
 assert.equal(await api.setAnimations({slideIndex:0,items:[item,{...item,sourceId:'e_missing'}]}),false)
 assert.equal(await api.setAdvanceTimes({times:[{slideIndex:0,ms:500},{slideIndex:1,ms:-1}]}),false)
 assert.equal(await api.setSlideSize({cx:0,cy:0}),null)
 assert.equal(changes,previousChanges)
 assert.deepEqual(await api.getAnimations(0),animations)
 assert.equal((await api.getShowTiming(0)).advanceMs,1250)
 await api.undo()
 assert.notEqual((await api.getShowTiming(0)).advanceMs,1250)
 assert.deepEqual(await api.getAnimations(0),animations)
})

test('Web deletes surviving members of a stale selection in one undo step',async t=>{
 const {bridge}=await nativeSlidesBridge(t)
 const {api}=bridge
 const {slides}=await api.openPptx(960)
 const ids=slide=>slide.nodes.filter(node=>!node.decoration).map(node=>node.sourceId)
 const original=ids(slides[0])
 const frame={slideIndex:0,kind:'rect',fitWidthPx:960,xPx:10,yPx:10,wPx:100,hPx:50}
 const first=await api.addElement(frame)
 const second=await api.addElement({...frame,xPx:160})
 const removed=await api.addElement({...frame,xPx:300})
 const missing=removed.sourceId
 await api.deleteElement({slideIndex:0,sourceId:missing})
 const deleted=await api.deleteElements({slideIndex:0,sourceIds:[first.sourceId,missing,second.sourceId]})
 assert.ok(deleted)
 assert.deepEqual(ids(deleted),original)
 assert.equal(await api.deleteElements({slideIndex:0,sourceIds:[missing]}),null)
 assert.equal(await api.deleteElements({slideIndex:0,sourceIds:[]}),null)
 assert.deepEqual(ids((await api.undo())[0]),ids(second.slide))
 assert.deepEqual(ids((await api.redo())[0]),original)
})

test('Web inserts tables with physical row heights independent of viewport width',async t=>{
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t)
 const opened=await bridge.api.openPptx(960)
 const frame={slideIndex:0,rows:3,cols:2,xPx:20,yPx:30,wPx:240,hPx:90}
 const cases=[{fitWidthPx:640,rowHeightEmu:370840},{fitWidthPx:1280,rowHeightEmu:370839.75},{fitWidthPx:960,rowHeightEmu:-1}]
 for(const options of cases)assert.ok((await bridge.api.addTable({...frame,...options}))?.sourceId)
 const exported=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/export`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:cases.length}})
 assert.equal(exported.statusCode,200)
 const xml=await (await JSZip.loadAsync(exported.rawPayload)).file(opened.slides[0].partPath).async('string')
 const frames=xml.match(/<p:graphicFrame(?:\s[^>]*)?>[\s\S]*?<\/p:graphicFrame>/g).filter(frame=>frame.includes('<a:tbl>')).slice(-cases.length)
 assert.equal(frames.length,cases.length)
 for(const [index,frameXml] of frames.entries()){
  const height=index<2?370840:Math.floor(Math.round(frame.hPx*opened.size.cx/960)/frame.rows)
  assert.deepEqual([...frameXml.matchAll(/<a:tr h="(\d+)"/g)].map(match=>Number(match[1])),Array(frame.rows).fill(height))
  if(index<2)assert.match(frameXml,new RegExp('<a:ext cx="\\d+" cy="'+height*frame.rows+'"'))
 }
})

test('Web keeps the edited table selected through row insertion, merge, split and cell typing',async t=>{
 const {bridge,app,fileId,revision,editorId}=await nativeSlidesBridge(t)
 await bridge.api.openPptx(960)
 const frame={slideIndex:0,fitWidthPx:960,xPx:42,yPx:75,wPx:350,hPx:90,rows:2,cols:2}
 await bridge.api.addTable(frame)
 const added=await bridge.api.addTable({...frame,xPx:402})
 const selected=result=>{
  const node=result.slide.nodes.find(n=>n.sourceId===result.sourceId&&n.type==='table')
  assert.ok(node,'selection must identify a rendered table')
  assert.ok(node.box.x>350,'the second table must stay selected')
  return result.sourceId
 }
 const original=selected(added)
 const cell=(slide,id)=>slide.nodes.find(node=>node.sourceId===id).cells.find(c=>c.row===0&&c.col===1)
 const before=cell(added.slide,original).fill
 const styled=await bridge.api.editTableStyle({slideIndex:0,sourceId:original,firstRow:false,bandRow:false,shadingColor:'#A91D42',cells:[{row:0,col:1}]})
 assert.equal(selected(styled),original)
 const flags=styled.slide.nodes.find(node=>node.sourceId===original).styleFlags
 assert.equal(flags.firstRow,false)
 assert.equal(flags.bandRow,false)
 const fill=cell(styled.slide,original).fill
 assert.equal(fill.kind,'solid')
 assert.equal(fill.color.toUpperCase(),'#A91D42')
 assert.deepEqual(cell((await bridge.api.undo())[0],original).fill,before)
 assert.deepEqual(cell((await bridge.api.redo())[0],original).fill,fill)
 const inserted=await bridge.api.tableStructure({slideIndex:0,sourceId:original,kind:'insert-row',index:1})
 const merged=await bridge.api.tableMerge({slideIndex:0,sourceId:selected(inserted),kind:'merge-right',row:0,col:0})
 const split=await bridge.api.tableMerge({slideIndex:0,sourceId:selected(merged),kind:'split',row:0,col:0})
 await bridge.api.editTableCell({slideIndex:0,sourceId:selected(split),row:2,col:1,paragraphs:[{runs:[{text:'单元格文字',bold:true}]}]})
 const exported=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/export`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:9}})
 assert.equal(exported.statusCode,200)
 const xml=await (await JSZip.loadAsync(exported.rawPayload)).file(added.slide.partPath).async('string')
 const tables=xml.match(/<a:tbl>[\s\S]*?<\/a:tbl>/g)
 assert.equal(tables.at(-2).includes('单元格文字'),false)
 const rows=tables.at(-1).match(/<a:tr [^>]*>[\s\S]*?<\/a:tr>/g)
 assert.equal(rows.length,3)
 assert.match(rows[0],/<a:srgbClr val="A91D42"/)
 const cells=rows[2].match(/<a:tc(?:\s[^>]*)?>[\s\S]*?<\/a:tc>/g)
 assert.match(cells[1],/<a:rPr[^>]* b="1"[^>]*>[\s\S]*?单元格文字/)
})

test('AI layout audit gets the edited page number after a same-batch slide move',async t=>{
 const app=await createApiShell(),fileId=randomUUID(),revision=randomUUID(),editorId=randomUUID(),deck=await bytes()
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async()=>{}},revisions:{},host:slidesHost})
 t.after(async()=>{slides.closeAll();await app.close()})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const bridge=createSlidesBridge({getState:()=>({revision:{revision},name:'deck.pptx',lease:{editorId,leaseEpoch:1}})},fileId,{language:'en'},{fetchImpl:async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:'a'.repeat(43)})
  const res=await app.inject({method:init.method,url,headers:mockSessionHeaders,payload:JSON.parse(init.body)})
  return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})
 }})
 t.after(()=>bridge.dispose())
 const initial=await bridge.api.openPptx(960)
 const result=await bridge.api.applyTxn({ops:[
  {op:'duplicateSlide',target:{slide:0}},
  {op:'setText',target:{slide:0,el:'e_904989a1'},paragraphs:[{runs:[{text:'First size',fontSize:18}]}]},
  {op:'setText',target:{slide:0,el:'e_904989a1'},paragraphs:[{runs:[{text:'Changed size',fontSize:12}]}]},
  {op:'setTransform',target:{slide:0,el:'e_904989a1'},box:{x:14000000,y:500000,cx:4000000,cy:1000000}},
  {op:'moveSlide',target:{slide:0},to:1},
 ]})
 assert.equal(result.applied,true,JSON.stringify(result.failures))
 assert.equal(result.slides[1].partPath,initial.slides[0].partPath)
 const [firstText,resized]=result.records.filter(record=>record.op==='setText')
 assert.equal(firstText.note,undefined)
 assert.match(resized.note,/font size changed 18pt → 12pt/)
 assert.equal(resized.target,'1/e_904989a1')
 assert.equal(result.records.find(record=>record.op==='moveSlide').target,'1')
 const editedTarget=result.records.find(record=>record.op==='setTransform').target
 assert.equal(editedTarget,'1/e_904989a1')
 const editedPage=Number(editedTarget.split('/')[0])
 assert.equal(editedPage,1)
 assert.match(auditSlideLayout(result.slides[editedPage]).join('\n'),/Off slide:/)
 const invalid=await app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/apply`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:1,ops:[
  {op:'addTable',target:{slide:1},offset:{x:0,y:0,cx:1000000,cy:1000000},rows:1,cols:1,colWidthsEmu:[0]},
 ]}})
 assert.equal(invalid.statusCode,400)
 const editTitle=runs=>bridge.api.applyEditScript({slideIndex:1,fitWidthPx:960,boxes:[],edits:[
  {kind:'text',id:'e_904989a1',paragraphs:[{runs}]},
 ]})
 const restored=await editTitle([{text:'Restored size',fontSize:18}])
 assert.equal(restored.notes.length,1)
 assert.match(restored.notes[0],/^e_904989a1: font size changed 12pt → 18pt/)
 assert.equal((await editTitle([{text:'Keep this size'}])).notes,undefined)
})

test('AI rollback routes restore multiple native edits and fence lease, revision and generation',async t=>{
 const app=await createApiShell(),fileId=randomUUID(),revision=randomUUID(),editorId=randomUUID(),deck=await bytes()
 let leaseActive=true
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async(_token,_id,input)=>{if(!leaseActive||input.editorId!==editorId||input.leaseEpoch!==1)throw Object.assign(new Error('lease'),{statusCode:409})}},revisions:{},host:slidesHost})
 t.after(async()=>{slides.closeAll();await app.close()})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const post=(method,payload={})=>app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/${method}`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:0,...payload}})
 const original=(await post('open')).json().slides
 const begin=await post('history-batch-begin');assert.equal(begin.statusCode,200,begin.body);assert.deepEqual(begin.json(),{opened:true})
 assert.equal((await post('apply',{ops:[{op:'setText',target:{slide:0,el:'e_904989a1'},paragraphs:[{runs:[{text:'AI text'}]}]}]})).statusCode,200)
 assert.equal((await post('apply',{generation:1,ops:[{op:'setNotes',target:{slide:0},text:'AI notes'}]})).statusCode,200)
 const end=await post('history-batch-end',{generation:2});assert.equal(end.statusCode,200,end.body)
 const snapshotId=end.json().snapshotId;assert.equal(typeof snapshotId,'number');assert.deepEqual(end.json().history,{canUndo:true,canRedo:false})
 for(const input of [{generation:1},{generation:2,revision:randomUUID()},{generation:2,leaseEpoch:2}])assert.equal((await post('snapshot-restore',{snapshotId,...input})).statusCode,409)
 const restored=await post('snapshot-restore',{generation:2,snapshotId});assert.equal(restored.statusCode,200,restored.body);assert.deepEqual(restored.json().slides,original)
 assert.equal((await post('notes',{generation:3,index:0})).json().text,'')
 assert.equal((await post('snapshot-restore',{generation:3,snapshotId})).json().slides,null)
 leaseActive=false
 assert.equal((await post('history-batch-begin',{generation:3})).statusCode,409)
})

// A minimal verified build output so the /native-pptx static route can start.
async function fakeSlidesDist(t){
 const directory=await mkdtemp(join(tmpdir(),'dyoffice-native-slides-'))
 t.after(()=>rm(directory,{recursive:true,force:true}))
 await mkdir(join(directory,'.vite'),{recursive:true})
 await mkdir(join(directory,'assets'),{recursive:true})
 await writeFile(join(directory,'index.html'),'<!doctype html><div id="slides-root"></div>')
 await writeFile(join(directory,'assets','main.js'),'export {}')
 await writeFile(join(directory,'.vite','manifest.json'),JSON.stringify({slides:{file:'assets/main.js',css:[],assets:[]}}))
 await writeFile(join(directory,'.vite','native-assets.json'),JSON.stringify(['assets/main.js']))
 return directory
}

async function fixture(t,deck=bytes){
 const f=await fileFixture(t,{nativeSlidesDirectory:await fakeSlidesDist(t),slidesHost})
 const file=await importFile(f,f.alice.token,await deck(),'acceptance.pptx')
 const csrf=createCsrfService({db:f.db,deploymentId:f.deploymentId,origin:restrictedOrigin,key:f.csrfKey})
 const headers=(token=f.alice.token)=>({cookie:'__Host-dyoffice-session='+token,origin:restrictedOrigin,'x-csrf-token':csrf.sessionToken(token)})
 const leases=createLeaseService({transactions:f.transactions}),editorId=randomUUID(),lease=await leases.acquireLease(f.alice.token,file.file.fileId,{editorId})
 return {...f,file,csrf,headers,authority:{editorId,leaseEpoch:lease.leaseEpoch}}
}

test('PPTX editor assets cannot advertise editing without a session host',async t=>{
 const f=await fileFixture(t,{buildApp:false})
 const directory=await fakeSlidesDist(t)
 await assert.rejects(async()=>{
  const app=await buildLocalApp({
   db:f.db,businessPool:f.businessPool,passwords:f.passwords,deploymentId:f.deploymentId,
   origin:restrictedOrigin,csrfKey:f.csrfKey,objectStore:f.objects,nativeSlidesDirectory:directory,
  })
  await app.close()
 },{message:'Native slides require a session host'})
})

test('generated pages round trip through the HTTP routes and isolated PPTX worker',async t=>{
 const app=await createApiShell()
 const fileId=randomUUID(),revision=randomUUID(),editorId=randomUUID()
 const input=await JSZip.loadAsync(await bytes())
 const presentation=await input.file('ppt/presentation.xml').async('string')
 input.file('ppt/presentation.xml',presentation.replace('cx="12192000"','cx="9144000"'))
 const deck=await input.generateAsync({type:'nodebuffer'})
 const slides=createSlidesService({
  files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},
  leases:{renewLease:async()=>{}},revisions:{},host:slidesHost,
 })
 t.after(async()=>{slides.closeAll();await app.close()})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const url='/api/v1/files/'+fileId+'/slides/'
 const post=(method,payload={})=>app.inject({method:'POST',url:url+method,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:0,...payload}})
 const opened=await post('open')
 assert.equal(opened.statusCode,200,opened.body)
 assert.deepEqual(opened.json().size,{cx:9144000,cy:6858000})
 const titles=['Overview','Results','Methods','Next steps']
 const generated=await Promise.all(titles.map(text=>{
  const specJson=JSON.stringify({elements:[{type:'text',x:40,y:40,w:600,h:120,paragraphs:[{runs:[{text}]}]}]})
  return post('generate-page',{specJson,images:[]})
 }))
 for(const response of generated)assert.equal(response.statusCode,200,response.body)
 const markers=generated.map(response=>response.json().marker)
 const landed=await post('generated-pages',{markers,mode:'replace'})
 assert.equal(landed.statusCode,200,landed.body)
 assert.equal(landed.json().slides.length,titles.length)
 assert.equal(landed.json().generation,1)
 assert.deepEqual(landed.json().size,{cx:12192000,cy:6858000})
 const pageText=landed.json().slides.map(page=>page.nodes.flatMap(node=>node.text?.lines?.flatMap(line=>line.runs.map(run=>run.text))??[]).join(''))
 assert.deepEqual(pageText,titles)
 const undone=await post('undo',{generation:1})
 assert.equal(undone.statusCode,200,undone.body)
 assert.deepEqual(undone.json().size,opened.json().size)
 assert.deepEqual(undone.json().slides,opened.json().slides)
 const added=await post('apply',{generation:2,ops:[{op:'addComment',target:{slide:0},author:'Web User',text:'Review this slide'}]})
 assert.equal(added.statusCode,200,added.body)
 const comments=(await post('comments',{generation:3,index:0})).json()
 assert.deepEqual(comments.map(comment=>comment.text),['Review this slide'])
 const removed=await post('apply',{generation:3,ops:[{op:'deleteComment',target:{slide:0},authorId:comments[0].authorId,idx:comments[0].idx}]})
 assert.equal(removed.statusCode,200,removed.body)
 assert.deepEqual((await post('comments',{generation:4,index:0})).json(),[])
})

test('chart edits preserve the imported chart confirmation and session fences',async t=>{
 const f=await fixture(t,async()=>{
  const session=await slidesHost.openSession({fileId:randomUUID(),revision:randomUUID(),bytes:await bytes()})
  try{
   await session.apply(0,[{op:'addChart',target:{slide:0},kind:'bar',categories:['A'],series:[{name:'S',values:[3]}],offset:{x:1000,y:1000,cx:3000000,cy:2000000}}])
   const zip=await JSZip.loadAsync((await session.exportBytes(1)).bytes)
   const path='ppt/slides/slide1.xml'
   const xml=await zip.file(path).async('string')
   assert.match(xml,/ descr="aislides-chart"/)
   zip.file(path,xml.replace(' descr="aislides-chart"',''))
   return await zip.generateAsync({type:'nodebuffer'})
  }finally{session.close()}
 })
 const url='/api/v1/files/'+f.file.file.fileId+'/slides/'
 const post=(method,input={})=>f.app.inject({method:'POST',url:url+method,headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:0,...input}})
 const opened=await post('open')
 assert.equal(opened.statusCode,200,opened.body)
 const chart=opened.json().slides[0].nodes.find(node=>node.type==='chart')
 assert.ok(chart && !chart.appCreated)
 const input={slide:0,sourceId:chart.sourceId,patch:{title:'Updated chart'}}
 const direct=await post('apply',{ops:[{op:'setChart',target:{slide:0,el:chart.sourceId},patch:input.patch}]})
 assert.equal(direct.statusCode,400,direct.body)
 const first=await post('chart-edit',input)
 assert.equal(first.statusCode,200,first.body)
 assert.deepEqual(first.json(),{confirmationRequired:true})
 assert.equal((await post('open')).json().dirty,false)
 assert.equal((await post('chart-edit',{...input,confirmed:true,generation:1})).statusCode,409)
 assert.equal((await post('chart-edit',{...input,confirmed:true,leaseEpoch:f.authority.leaseEpoch+1})).statusCode,409)
 const edited=await post('chart-edit',{...input,confirmed:true})
 assert.equal(edited.statusCode,200,edited.body)
 assert.equal(edited.json().generation,1)
 assert.ok(edited.json().slide.nodes.find(node=>node.type==='chart').labels.some(label=>label.text==='Updated chart'))
 const again=await post('chart-edit',{...input,sourceId:edited.json().sourceId,patch:{title:'Another title'},generation:1})
 assert.equal(again.statusCode,200,again.body)
 assert.equal(again.json().generation,2)
})

test('authenticated slides routes pin revisions, fence generations and reject foreign owners',async t=>{
 const f=await fixture(t)
 const url='/api/v1/files/'+f.file.file.fileId+'/slides/'
 const opened=await f.app.inject({method:'POST',url:url+'open',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:0,fitWidthPx:1280}})
 assert.equal(opened.statusCode,200,opened.body)
 assert.equal(opened.headers['cache-control'],'private, no-store')
 assert.equal(opened.json().generation,0)
 assert.equal(opened.json().dirty,false)
 assert.equal(opened.json().slides.length,2)
 assert.equal(opened.json().slides[0].partPath,'ppt/slides/slide1.xml')
 assert.deepEqual(opened.json().history,{canUndo:false,canRedo:false})
 assert.equal(Object.hasOwn(opened.json(),'sessionId'),false)
 for(const token of [f.bob.token,f.adminSigned.token])assert.equal((await f.app.inject({method:'POST',url:url+'open',headers:f.headers(token),payload:{...f.authority,revision:f.file.file.revision,generation:0,fitWidthPx:1280}})).statusCode,404)
 assert.equal((await f.app.inject({method:'POST',url:url+'open',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:0,fitWidthPx:1280,path:'/etc/passwd'}})).statusCode,400)
 assert.equal((await f.app.inject({method:'POST',url:url+'open',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:9,fitWidthPx:1280}})).statusCode,409)
 const applied=await f.app.inject({method:'POST',url:url+'apply',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:0,ops:[{op:'setText',target:{slide:0,el:'e_904989a1'},paragraphs:[{runs:[{text:'web edited'}]}]}]}})
 assert.equal(applied.statusCode,200,applied.body)
 assert.deepEqual(applied.json().changed,[0])
 assert.equal(applied.json().dirty,true)
 assert.deepEqual(applied.json().history,{canUndo:true,canRedo:false})
 assert.deepEqual(applied.json().created,[])
 const shapeAdd=await f.app.inject({method:'POST',url:url+'apply',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:1,ops:[{op:'addElement',target:{slide:0},kind:'roundRect',offset:{x:914400,y:914400,cx:1828800,cy:914400},fill:'#204060'}]}})
 assert.equal(shapeAdd.statusCode,200,shapeAdd.body)
 assert.match(shapeAdd.json().created[0].id,/^spnew_/)
 assert.equal(shapeAdd.json().created[0].slide,0)
 const notes=await f.app.inject({method:'POST',url:url+'apply',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:2,ops:[{op:'setNotes',target:{slide:0},text:'speaker notes'}]}})
 assert.equal(notes.statusCode,200,notes.body)
 assert.equal(notes.json().generation,3)
 assert.equal((await f.app.inject({method:'POST',url:url+'apply',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3,ops:[{op:'addPicture',target:{slide:0},offset:{x:0,y:0,cx:1,cy:1},bytes:'aGk=',ext:'png'}]}})).statusCode,400)
 const image=await f.app.inject({method:'POST',url:url+'media',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3,mode:'insert',slide:9,xPx:0,yPx:0,wPx:100,hPx:100,fitWidthPx:1280,bytesBase64:'aGVsbG8=',ext:'png'}})
 assert.equal(image.statusCode,400,'image route rejects invalid media and slide targets')
 assert.equal((await f.app.inject({method:'POST',url:url+'media',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3,mode:'nope'}})).statusCode,400)
 const slides=await f.app.inject({method:'POST',url:url+'slides',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3}})
 assert.equal(slides.statusCode,200,slides.body)
 assert.equal(slides.json().slides.length,2)
 const single=await f.app.inject({method:'POST',url:url+'slide',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3,index:0,fitWidthPx:640}})
 assert.equal(single.statusCode,200)
 assert.equal(single.json().widthPx,640)
 assert.equal(single.json().partPath,'ppt/slides/slide1.xml')
 const undone=await f.app.inject({method:'POST',url:url+'undo',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:3}})
 assert.equal(undone.statusCode,200,undone.body)
 assert.equal(undone.json().generation,4)
 assert.equal(undone.json().dirty,true)
 assert.equal(undone.json().slides.length,2)
 const redone=await f.app.inject({method:'POST',url:url+'redo',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:4}})
 assert.equal(redone.statusCode,200)
 assert.equal(redone.json().slides.length,2)
 assert.equal(redone.json().dirty,true,'redo restores the saved-and-further state')
 const draft=await f.app.inject({method:'POST',url:url+'export',headers:f.headers(),payload:{...f.authority,revision:f.file.file.revision,generation:5}})
 assert.equal(draft.statusCode,200,draft.body)
 assert.equal(draft.headers['content-type'],'application/octet-stream')
 assert.equal(draft.headers['x-slides-generation'],'5')
 assert.deepEqual([...draft.body.slice(0,2)],['P','K'])
 // CSRF and origin enforcement mirror every other authenticated route.
 const missingCsrf=f.headers();delete missingCsrf['x-csrf-token']
 assert.equal((await f.app.inject({method:'POST',url:url+'open',headers:missingCsrf,payload:{...f.authority,revision:f.file.file.revision,generation:5,fitWidthPx:1280}})).statusCode,403)
 assert.equal((await f.app.inject({method:'POST',url:url+'open',headers:{...f.headers(),origin:'https://foreign.example'},payload:{...f.authority,revision:f.file.file.revision,generation:5,fitWidthPx:1280}})).statusCode,403)
})

test('slides uploads stage a T06 draft and commit into a new head the session adopts',async t=>{
 const f=await fixture(t)
 const fileId=f.file.file.fileId,base=f.file.file.revision
 const url='/api/v1/files/'+fileId+'/slides/'
 await f.app.inject({method:'POST',url:url+'open',headers:f.headers(),payload:{...f.authority,revision:base,generation:0,fitWidthPx:1280}})
 await f.app.inject({method:'POST',url:url+'apply',headers:f.headers(),payload:{...f.authority,revision:base,generation:0,ops:[{op:'setText',target:{slide:0,el:'e_904989a1'},paragraphs:[{runs:[{text:'committed edit'}]}]}]}})
 const leases=createLeaseService({transactions:f.transactions}),revisions=createRevisionService({transactions:f.transactions,objects:f.objects,files:f.files})
 const editorId=f.authority.editorId,lease=await leases.acquireLease(f.alice.token,fileId,{editorId})
 const draft=await f.app.inject({method:'POST',url:url+'uploads',headers:f.headers(),payload:{baseRevision:base,leaseEpoch:lease.leaseEpoch,editorId,request:{revision:base,generation:1}}})
 assert.equal(draft.statusCode,200,draft.body)
 assert.match(draft.json().sha256,/^[a-f0-9]{64}$/)
 assert.equal(draft.json().baseRevision,base)
 assert.equal(draft.json().leaseEpoch,lease.leaseEpoch)
 assert.equal((await f.files.openFile(f.alice.token,fileId)).file.revision,base)
 const saved=await revisions.commitRevision(f.alice.token,{fileId,uploadId:draft.json().uploadId,baseRevision:base,leaseEpoch:lease.leaseEpoch,idempotencyKey:randomUUID()})
 assert.equal(saved.sha256,draft.json().sha256)
 const output=await f.files.readFile(f.alice.token,fileId,saved.revision)
 const archive=await JSZip.loadAsync(output)
 assert.match(await archive.file('ppt/slides/slide1.xml').async('string'),/committed edit/)
 assert.equal(await archive.file('customXml/t10-preserve.xml').async('string'),'<probe>Untouched custom part</probe>')
 // The stale base now conflicts and the old pin is re-pinned transparently onto the head.
 assert.equal((await f.app.inject({method:'POST',url:url+'uploads',headers:f.headers(),payload:{baseRevision:base,leaseEpoch:lease.leaseEpoch,editorId,request:{revision:base,generation:1}}})).statusCode,409)
 const after=await f.app.inject({method:'POST',url:url+'slides',headers:f.headers(),payload:{...f.authority,revision:saved.revision,generation:1}})
 assert.equal(after.statusCode,200,after.body)
 assert.equal(after.json().generation,1)
})

test('static native slides entry authorizes owners, serves build assets and gates capabilities',async t=>{
 const f=await fixture(t)
 const path='/native-pptx/?fileId='+f.file.file.fileId
 assert.equal((await f.app.inject({url:path})).statusCode,401)
 assert.equal((await f.app.inject({url:path,headers:{cookie:'__Host-dyoffice-session='+f.bob.token}})).statusCode,404)
 const html=await f.app.inject({url:path,headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})
 assert.equal(html.statusCode,200)
 assert.equal(html.headers['cache-control'],'private, no-store')
 assert.equal((await f.app.inject({url:'/native-pptx/assets/main.js'})).statusCode,401)
 assert.equal((await f.app.inject({url:'/native-pptx/assets/main.js',headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})).statusCode,200)
 assert.equal((await f.app.inject({url:'/native-pptx/src/editors/slides-entry.tsx',headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})).statusCode,404)
 assert.deepEqual((await f.app.inject({url:'/api/v1/capabilities',headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})).json(),{docx:'unsupported',xlsx:'unsupported',pptx:'editable',pdf:'unsupported',pptImport:'editable',odpImport:'editable',otpImport:'editable'})
 assert.equal((await f.app.inject({url:'/api/v1/files/'+f.file.file.fileId,headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})).json().capabilities.pptx,'editable')
 const doc=await importFile(f,f.alice.token,Buffer.from('not a docx'),'broken.docx').catch(()=>null)
 void doc
 assert.equal((await f.app.inject({url:'/native-pptx/?fileId='+randomUUID(),headers:{cookie:'__Host-dyoffice-session='+f.alice.token}})).statusCode,404)
})

test('PPTX links and animations read routes use the pinned generation and reject unoffered request fields',async t=>{
 const f=await fixture(t),id=f.file.file.fileId
 const request={revision:f.file.file.revision,generation:0,...f.authority}
 const post=(method,payload,headers=f.headers())=>f.app.inject({method:'POST',url:`/api/v1/files/${id}/slides/${method}`,headers,payload})
 assert.equal((await post('open',request)).statusCode,200)
 const items=[{sourceId:'e_904989a1',effect:'fade',trigger:'onClick',durationMs:500,delayMs:0}]
 const target={slide:0,el:'e_904989a1'},paragraphs=[{runs:[
  {text:'Plain ',link:null,redact:null},
  {text:'Details',link:{kind:'url',url:'https://example.com/details'},redact:null},
  {text:'Next',link:{kind:'slide',slideIndex:1},redact:null},
 ]}]
 const edit=await post('apply',{...request,ops:[{op:'setText',target,paragraphs},{op:'setLink',target,link:{kind:'url',url:'https://example.com'}},{op:'setAnimations',target:{slide:0},items}]})
 assert.equal(edit.statusCode,200,edit.body)
 const current={...request,generation:edit.json().generation,index:0}
 assert.equal((await post('animations',current)).json()[0].durationMs,500)
 assert.equal((await post('links',current)).json()[0].target.url,'https://example.com')
 const runs=await post('run-links',current)
 assert.equal(runs.statusCode,200,runs.body)
 const render=await post('slides',{...request,generation:current.generation})
 assert.equal(render.statusCode,200,render.body)
 const sourceId=render.json().slides[0].nodes.find(node=>JSON.stringify(node).includes('"text":"Details"'))?.sourceId
 assert.ok(sourceId,'run link IDs must match the render nodes used for hit testing')
 assert.deepEqual(runs.json(),[
  {sourceId,paraIndex:0,runIndex:1,target:{kind:'url',url:'https://example.com/details'}},
  {sourceId,paraIndex:0,runIndex:2,target:{kind:'slide',slideIndex:1}},
 ])
 for(const method of ['animations','links','run-links']){
  assert.equal((await post(method,{...current,generation:0})).statusCode,409)
  assert.equal((await post(method,{...current,path:'/etc/passwd'})).statusCode,400)
  assert.equal((await post(method,current,f.headers(f.bob.token))).statusCode,404)
 }
 assert.equal((await post('run-links',{...current,leaseEpoch:current.leaseEpoch+1})).statusCode,409)
 assert.equal((await post('apply',{...request,generation:current.generation,ops:[{op:'setText',target,paragraphs:[{runs:[{text:'Rejected',link:{kind:'url',url:'file:///report.pdf'}}]}]}]})).statusCode,400)
 assert.deepEqual((await post('run-links',current)).json(),runs.json())
 const clear=await post('apply',{...request,generation:current.generation,ops:[{op:'setLink',target,link:null}]})
 assert.equal(clear.statusCode,200,clear.body)
 const cleared={...current,generation:clear.json().generation}
 assert.deepEqual((await post('links',cleared)).json(),[])
 const withoutSourceIds=links=>links.map(({sourceId,...link})=>link)
 assert.deepEqual(withoutSourceIds((await post('run-links',cleared)).json()),withoutSourceIds(runs.json()))

 const draft=await post('uploads',{...f.authority,baseRevision:request.revision,request:{revision:request.revision,generation:cleared.generation}})
 assert.equal(draft.statusCode,200,draft.body)
 const revisions=createRevisionService({transactions:f.transactions,objects:f.objects,files:f.files})
 const saved=await revisions.commitRevision(f.alice.token,{fileId:id,uploadId:draft.json().uploadId,baseRevision:request.revision,leaseEpoch:request.leaseEpoch,idempotencyKey:randomUUID()})
 const fresh=await slidesHost.openSession({fileId:id,revision:saved.revision,bytes:await f.files.readFile(f.alice.token,id,saved.revision)})
 t.after(()=>fresh.close())
 assert.deepEqual(withoutSourceIds(await fresh.runLinks(0,0)),withoutSourceIds(runs.json()))
 assert.deepEqual(await fresh.links(0,0),[])
})


test('PPTX chart reads enforce owner generation lease and strict input schema',async t=>{
 const f=await fixture(t),id=f.file.file.fileId,request={revision:f.file.file.revision,generation:0,...f.authority}
 const post=(method,payload,headers=f.headers())=>f.app.inject({method:'POST',url:`/api/v1/files/${id}/slides/${method}`,headers,payload})
 assert.equal((await post('open',request)).statusCode,200)
 const edit=await post('apply',{...request,ops:[{op:'addChart',target:{slide:0},kind:'bar',title:'Actual',categories:['Q1'],series:[{name:'Sales',values:[8]}],offset:{x:95250,y:95250,cx:3000000,cy:2000000}}]})
 assert.equal(edit.statusCode,200,edit.body)
 const view=await post('slides',{...request,generation:edit.json().generation}),chart=view.json().slides[0].nodes.find(node=>node.type==='chart')
 const current={...request,generation:edit.json().generation},queries=[['chart-data',{...current,index:0,sourceId:chart.sourceId}],['chart-color-schemes',current]]
 assert.equal((await post(...queries[0])).json().title,'Actual')
 assert.equal((await post(...queries[1])).json()[1].key,'colorful')
 for(const [method,input] of queries){
  assert.equal((await post(method,{...input,generation:0})).statusCode,409)
  assert.equal((await post(method,{...input,path:'/etc/passwd'})).statusCode,400)
  assert.equal((await post(method,input,f.headers(f.bob.token))).statusCode,404)
  assert.equal((await post(method,{...input,leaseEpoch:input.leaseEpoch+1})).statusCode,409)
 }
})

test('master edits are lease and generation fenced and exported from the original package', async t => {
 const app = await createApiShell(), fileId = randomUUID(), revision = randomUUID(), editorId = randomUUID()
 const deck = await bytes()
 const slides = createSlidesService({
  files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},
  leases:{renewLease:async(_token,_id,input)=>{if(input.editorId!==editorId||input.leaseEpoch!==1)throw Object.assign(new Error('lease'),{statusCode:409})}},
  revisions:{}, host:slidesHost,
 })
 t.after(async()=>{slides.closeAll();await app.close()})
 registerSlidesRoutes(app, slides, {authenticate:async()=>{}}, {originCheck(){},requireSession(){}})
 const post = (method,payload={}) => app.inject({method:'POST',url:`/api/v1/files/${fileId}/slides/${method}`,headers:mockSessionHeaders,payload:{revision,editorId,leaseEpoch:1,generation:0,...payload}})
 assert.equal((await post('open')).statusCode,200)
 const listed = await post('master-parts',{fitWidthPx:960})
 assert.equal(listed.statusCode,200,listed.body)
 const partPath = listed.json().items.find(item=>item.kind==='master').partPath
 const operation = {op:'addElement',kind:'textbox',offset:{x:0,y:0,cx:5000000,cy:400000},paragraphs:[{runs:[{text:'RouteMasterRoundTrip'}]}]}
 assert.equal((await post('master-edit',{leaseEpoch:2,partPath,operation})).statusCode,409)
 assert.equal((await post('master-edit',{partPath:'ppt/slides/slide1.xml',operation})).statusCode,400)
 const edited = await post('master-edit',{partPath,operation})
 assert.equal(edited.statusCode,200,edited.body)
 assert.equal(edited.json().generation,1)
 assert.equal(edited.json().dirty,true)
 assert.ok(edited.json().sourceId)
 assert.equal((await post('master-edit',{partPath,operation})).statusCode,409)
 const exported = await post('export',{generation:1})
 assert.equal(exported.statusCode,200,exported.body)
 const saved = await JSZip.loadAsync(exported.rawPayload)
 assert.match(await saved.file(partPath).async('string'),/RouteMasterRoundTrip/)

 slides.closeAll()
 const bridge=createSlidesBridge({getState:()=>({revision:{revision},name:'deck.pptx',lease:{editorId,leaseEpoch:1}})},fileId,{language:'en'},{fetchImpl:async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:'a'.repeat(43)})
  const response=await app.inject({method:init.method,url,headers:mockSessionHeaders,payload:JSON.parse(init.body)})
  return new Response(response.body,{status:response.statusCode,headers:{'content-type':'application/json'}})
 }})
 t.after(()=>bridge.dispose())
 await bridge.api.openPptx(960)
 const master = await bridge.api.masterEnter(960)
 assert.equal(master.items[0].partPath,partPath)
 const layout = master.items.find(item=>item.kind==='layout')
 assert.ok(await bridge.api.masterOpen(layout.partPath))
 const inserted = await bridge.api.masterAddElement({kind:'textbox',xPx:20,yPx:40,wPx:375,hPx:60,fitWidthPx:960,paragraphs:[{runs:[{text:'BridgeMasterLayout'}]}]})
 assert.ok(inserted.slide.nodes.some(node=>node.sourceId===inserted.sourceId))
 await bridge.api.masterEditText({sourceId:inserted.sourceId,paragraphs:[{runs:[{text:'StableLayoutElement'}]}]})
 await bridge.api.masterEditFill({sourceId:inserted.sourceId,fill:{gradient:{
  from:'#FFCC00',to:'#112233',path:'rect',center:{x:0.25,y:0.75},
 }}})
 assert.ok((await bridge.api.masterClose()).length)
 assert.equal(await bridge.api.isDirty(),true)
 const savedLayout = await post('export',{generation:3})
 assert.equal(savedLayout.statusCode,200)
 const layoutXml=await (await JSZip.loadAsync(savedLayout.rawPayload)).file(layout.partPath).async('string')
 assert.match(layoutXml,/StableLayoutElement/)
 assert.match(layoutXml,/<a:path path="rect"><a:fillToRect l="25000" t="75000" r="75000" b="25000"/)
 const added=await bridge.api.addElement({
  slideIndex:0,kind:'roundRect',xPx:30,yPx:40,wPx:200,hPx:100,fitWidthPx:960,
  text:'New shape label',paragraphs:[],fillColor:'#A1B2C380',stroke:{color:'#456789',widthPt:2.25},
 })
 assert.ok(added?.sourceId)
 const slide=added.slide
 const afterInsert=await post('export',{generation:4})
 assert.equal(afterInsert.statusCode,200)
 const insertXml=await (await JSZip.loadAsync(afterInsert.rawPayload)).file(slide.partPath).async('string')
 const shapeXml=insertXml.match(/<p:sp(?:\s[^>]*)?>[\s\S]*?<\/p:sp>/g).find(xml=>xml.includes('New shape label'))
 assert.ok(shapeXml)
 for(const pattern of [/prst="roundRect"/,/val="A1B2C3"><a:alpha val="50196"/,/<a:ln w="28575"/,/val="456789"/])assert.match(shapeXml,pattern)
 const target={slideIndex:0,sourceId:added.sourceId}
 const stops=[{pos:0,color:'#AA1133'},{pos:1,color:'#3399FF'}]
 await bridge.api.editFill({...target,fill:{gradient:{from:'#AA1133',to:'#3399FF',angleDeg:22.5}}})
 await bridge.api.editStroke({...target,stroke:{color:'#225588',widthPt:2,dash:'dash',cap:'rnd',join:'bevel',compound:'dbl',gradient:{angleDeg:75,stops}}})
 const formatted=await post('export',{generation:6})
 assert.equal(formatted.statusCode,200,formatted.body.slice(0,100))
 const slideXml=await (await JSZip.loadAsync(formatted.rawPayload)).file(slide.partPath).async('string')
 for(const pattern of [/<a:lin ang="1350000"/,/<a:lin ang="4500000"/,/<a:prstDash val="dash"/,/cap="rnd"/,/<a:bevel\s*\//,/cmpd="dbl"/])assert.match(slideXml,pattern)
 assert.ok(await bridge.api.beginHistoryBatch())
 const line=await bridge.api.addElement({slideIndex:0,kind:'lineArrow',xPx:30,yPx:40,wPx:160,hPx:60,
  fitWidthPx:960,stroke:{color:'#000000',widthPt:1}})
 assert.ok(line?.sourceId)
 await bridge.api.flipElements({slideIndex:0,sourceIds:[line.sourceId],axis:'h'})
 await bridge.api.endHistoryBatch()
 const arrows=await post('export',{generation:8})
 assert.equal(arrows.statusCode,200)
 const arrowXml=await (await JSZip.loadAsync(arrows.rawPayload)).file(slide.partPath).async('string')
 const arrow=arrowXml.match(/<p:cxnSp>[\s\S]*?<\/p:cxnSp>/g)?.find(xml=>xml.includes('type="triangle"')&&xml.includes('flipH="1"'))
 assert.ok(arrow)
 assert.match(arrow,/<a:ln w="12700"/)
 const undone=await bridge.api.undo()
 assert.ok(undone[0].nodes.some(node=>node.sourceId===added.sourceId))
 assert.ok(!undone[0].nodes.some(node=>node.sourceId===line.sourceId))

})

async function numberedDeck(){
 const zip=await JSZip.loadAsync(await bytes()),numberedPart='ppt/slides/slide2.xml'
 const slideXml=await zip.file(numberedPart).async('string')
 zip.file(numberedPart,slideXml.replace(/<a:r>[\s\S]*?<\/a:r>/,'<a:fld id="{D9047A8C-12C1-445A-8D35-2B52209B9889}" type="slidenum"><a:rPr lang="en-US"/><a:t>2</a:t></a:fld>'))
 return zip.generateAsync({type:'nodebuffer'})
}

test('Web structural edits refresh inserted pages and shifted automatic page numbers',async t=>{
 const {bridge,app}=await nativeSlidesBridge(t,undefined,numberedDeck)
 const reads=[]
 app.addHook('preHandler',async req=>{
  if(req.url.endsWith('/slides/slides'))reads.push(req.body.indexes)
 })
 const {api}=bridge
 const opened=await api.openPptx(960)
 const original=opened.slides.map(slide=>slide.partPath)
 const inserted=await api.addBlankSlide({sourceIndex:0,fitWidthPx:960})
 const blank=inserted.order[inserted.index]
 assert.deepEqual(inserted.order,[original[0],blank,original[1]])
 const verify=(update,number,expectedPaths)=>{
  assert.deepEqual(update.slides.map(slide=>slide.partPath),expectedPaths)
  const numbered=update.slides.find(slide=>slide.partPath===original[1])
  assert.ok(numbered.nodes.some(n=>n.text?.lines.some(line=>line.runs.some(run=>run.text===String(number)))))
 }
 verify(inserted,3,[blank,original[1]])
 const moved=await api.moveSlide({fromIndex:2,toIndex:0})
 verify(moved,1,[original[1]])
 const deleted=await api.deleteSlide(2)
 assert.deepEqual(deleted.order,[original[1],original[0]])
 assert.deepEqual(deleted.slides,[])
 assert.deepEqual(reads,[[1,2],[0]])
 assert.deepEqual((await api.undo()).map(slide=>slide.partPath),moved.order)
 const copies=await api.duplicateSlides({slideIndexes:[0,2],fitWidthPx:960})
 assert.equal(copies.index,3)
 assert.deepEqual(copies.order.slice(0,3),moved.order)
 assert.deepEqual(copies.slides.map(slide=>slide.partPath),copies.order.slice(3))
 assert.ok(copies.slides[0].nodes.some(n=>n.text?.lines.some(line=>line.runs.some(run=>run.text==='4'))))
 assert.deepEqual(reads.at(-1),[3,4])
})

test('Web PPTX clipboard pastes editable pages and objects across decks and preserves native undo',async t=>{
 const app=await createApiShell(),revision=randomUUID(),editorId=randomUUID()
 const numberedPart='ppt/slides/slide2.xml',deck=await numberedDeck()
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async()=>{}},revisions:{},host:slidesHost})
 t.after(async()=>{slides.dispose();await app.close()})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const fetchFor=token=>async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:'a'.repeat(43)})
  const res=await app.inject({method:init.method,url,payload:JSON.parse(init.body),headers:{cookie:'__Host-dyoffice-session='+token}})
  return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})
 }
 const alice='a'.repeat(43),bob='b'.repeat(43)
 const open=async(token=alice)=>{
  const id=randomUUID()
  const bridge=createSlidesBridge({getState:()=>({revision:{revision},name:'deck.pptx',lease:{editorId,leaseEpoch:1}})},id,{language:'en'},{fetchImpl:fetchFor(token)})
  t.after(()=>bridge.dispose())
  return {id,api:bridge.api,opened:await bridge.api.openPptx(960)}
 }
 const source=await open(),target=await open(),other=await open(bob)
 const text='剪贴板 round trip'
 const slideText=slide=>slide.nodes.map(node=>node.text?.lines?.flatMap(line=>line.runs.map(run=>run.text)).join('')??'').join('\n')
 const title=await source.api.addElement({slideIndex:0,kind:'textbox',xPx:80,yPx:80,wPx:240,hPx:45,fitWidthPx:960})
 const edited=await source.api.editText({slideIndex:0,sourceId:title.sourceId,paragraphs:[{runs:[{text}]}]})
 assert.ok(slideText(edited).includes(text))
 const png=PNG.sync.write({width:1,height:1,data:Buffer.from([255,0,0,255])}).toString('base64')
 assert.equal(await source.api.copySlides({slideIndexes:[0],pngs:[png]}),true)
 assert.equal(await other.api.pasteSlide({afterIndex:1,fitWidthPx:960}),null,'clipboard handle is bound to Alice’s session')
 assert.equal((await other.api.getRenderSlides()).length,2)
 await source.api.editText({slideIndex:0,sourceId:title.sourceId,paragraphs:[{runs:[{text:'Changed after copy'}]}]})
 assert.deepEqual(await target.api.clipboardExternal(),{kind:'slide'})
 assert.ok(slideText(target.opened.slides[1]).split('\n').includes('2'))
 const pasted=await target.api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.equal(pasted.index,1)
 const renumbered=pasted.slides.find(slide=>slide.partPath===numberedPart)
 assert.ok(slideText(renumbered).split('\n').includes('3'))
 assert.equal(pasted.count,1)
 assert.equal(pasted.order.length,3)
 assert.ok(slideText(pasted.slides.find(slide=>slide.partPath===pasted.order[pasted.index])).includes(text))
 const repasted=await target.api.repasteSlide({mode:'source',fitWidthPx:960})
 assert.equal(repasted.order.length,3)
 assert.ok(slideText(repasted.slides.find(slide=>slide.partPath===repasted.order[repasted.index])).includes(text))
 const bitmap=await target.api.repasteSlide({mode:'picture',fitWidthPx:960})
 assert.equal(bitmap.count,0)
 assert.equal(bitmap.order.length,2)
 assert.ok(slideText(bitmap.slides.find(slide=>slide.partPath===numberedPart)).split('\n').includes('2'))
 assert.equal(bitmap.slides.find(slide=>slide.partPath===bitmap.order[bitmap.index]).nodes.filter(node=>node.type==='picture').length,1)
 assert.equal((await target.api.undo()).length,2)
 assert.equal(await target.api.repasteSlide({mode:'source',fitWidthPx:960}),null)
 await source.api.editText({slideIndex:0,sourceId:title.sourceId,paragraphs:[{runs:[{text}]}]})
 const sourceWithLink=await source.api.setLink({slideIndex:0,sourceId:title.sourceId,target:{kind:'slide',slideIndex:1}})
 const [link]=await source.api.getSlideLinks(0)
 const linkedTitle=sourceWithLink.nodes.find(node=>node.sourceId===link.sourceId||node.durableId===link.sourceId)
 assert.ok(linkedTitle)
 assert.equal(await source.api.copyElements({slideIndex:0,sourceIds:[linkedTitle.sourceId]}),1)
 assert.equal(await other.api.pasteElements({slideIndex:1,fitWidthPx:960}),null,'another account cannot use the element reference')
 const sameFile=await source.api.pasteElements({slideIndex:1,fitWidthPx:960})
 assert.ok(sameFile)
 assert.deepEqual((await source.api.getSlideLinks(1)).map(link=>link.target),[{kind:'slide',slideIndex:1}])
 const inserted=await target.api.pasteElements({slideIndex:1,fitWidthPx:960})
 assert.equal(inserted.sourceIds.length,1)
 assert.ok(slideText(inserted.slide).includes(text))
 assert.deepEqual(await target.api.getSlideLinks(1),[])
 const duplicate=await target.api.duplicateElements({slideIndex:1,sourceIds:inserted.sourceIds,dxPx:16,dyPx:16,fitWidthPx:960})
 assert.equal(duplicate.sourceIds.length,1)
 assert.notEqual(duplicate.sourceIds[0],inserted.sourceIds[0])
 const originalBox=inserted.slide.nodes.find(node=>node.sourceId===inserted.sourceIds[0]).box
 const duplicateBox=duplicate.slide.nodes.find(node=>node.sourceId===duplicate.sourceIds[0]).box
 assert.ok(Math.abs(duplicateBox.x-originalBox.x-16)<0.01)
 assert.ok(Math.abs(duplicateBox.y-originalBox.y-16)<0.01)
 const changed=await target.api.editText({slideIndex:1,sourceId:duplicate.sourceIds[0],paragraphs:[{runs:[{text:'Still editable'}]}]})
 assert.ok(slideText(changed).includes('Still editable'))
 const raw=await slides.exportDraft(alice,target.id,{revision,editorId,leaseEpoch:1,generation:7})
 const reopened=await openIsolatedPptxSession({fileId:'clipboard-reopen',revision,bytes:raw.bytes},{unsafeTestOnly:true})
 t.after(()=>reopened.close())
 assert.ok(slideText(await reopened.render(0,1)).includes('Still editable'))
 assert.deepEqual(await reopened.links(0,1),[])
})

test('Web PPTX clipboard keeps live same-file jumps and never sends stale jumps to a replacement slide',async t=>{
 const app=await createApiShell(),fileId=randomUUID(),editorId=randomUUID()
 let revision=randomUUID(),deck=await bytes()
 const token='a'.repeat(43)
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision,sha256:createHash('sha256').update(deck).digest('hex')}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async()=>{}},revisions:{},host:slidesHost})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const bridge=createSlidesBridge({getState:()=>({revision:{revision},name:'deck.pptx',lease:{editorId,leaseEpoch:1}})},fileId,{language:'en'}, {fetchImpl:async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:token})
  const res=await app.inject({method:init.method,url,payload:JSON.parse(init.body),headers:{cookie:'__Host-dyoffice-session='+token}})
  return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})
 }})
 t.after(async()=>{bridge.dispose();slides.dispose();await app.close()})
 const {api}=bridge
 await api.openPptx(960)
 const link=await api.addElement({slideIndex:0,kind:'textbox',xPx:80,yPx:80,wPx:240,hPx:45,fitWidthPx:960})
 assert.ok(await api.setLink({slideIndex:0,sourceId:link.sourceId,target:{kind:'slide',slideIndex:1}}))
 assert.equal(await api.copySlides({slideIndexes:[0]}),true)
 const first=await api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.deepEqual((await api.getSlideLinks(first.index)).map(link=>link.target),[{kind:'slide',slideIndex:2}])
 const second=await api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.deepEqual((await api.getSlideLinks(second.index)).map(link=>link.target),[{kind:'slide',slideIndex:3}])
 await api.undo()
 await api.undo()
 assert.ok(await api.deleteSlide(1))
 assert.ok(await api.addBlankSlide({sourceIndex:0}))
 const pasted=await api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.deepEqual(await api.getSlideLinks(pasted.index),[])

 const replaced=await JSZip.loadAsync(deck)
 replaced.file('ppt/slides/slide2.xml',await replaced.file('ppt/slides/slide1.xml').async('string'))
 deck=await replaced.generateAsync({type:'nodebuffer'})
 revision=randomUUID()
 await api.openPptx(960)
 const pastedAfterReplacement=await api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.deepEqual(await api.getSlideLinks(pastedAfterReplacement.index),[])
})

test('Web PPTX clipboard restores the target of incoming jumps when a cut slide returns to its deck',async t=>{
 const app=await createApiShell(),fileId=randomUUID(),editorId=randomUUID(),revision=randomUUID(),deck=await bytes()
 const token='a'.repeat(43)
 const slides=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:deck})},leases:{renewLease:async()=>{}},revisions:{},host:slidesHost})
 registerSlidesRoutes(app,slides,{authenticate:async()=>{}},{originCheck(){},requireSession(){}})
 const createBridge=id=>createSlidesBridge({getState:()=>({revision:{revision},name:'cut.pptx',lease:{editorId,leaseEpoch:1}})},id,{language:'en'},{fetchImpl:async(url,init)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:token})
  const res=await app.inject({method:init.method,url,payload:JSON.parse(init.body),headers:{cookie:'__Host-dyoffice-session='+token}})
  return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})
 }})
 const bridge=createBridge(fileId), other=createBridge(randomUUID())
 t.after(async()=>{other.dispose();bridge.dispose();slides.dispose();await app.close()})
 const {api}=bridge
 const opened=await api.openPptx(960)
 const originalPath=opened.slides[1].partPath
 const link=await api.addElement({slideIndex:0,kind:'textbox',xPx:80,yPx:80,wPx:240,hPx:45,fitWidthPx:960})
 assert.ok(await api.setLink({slideIndex:0,sourceId:link.sourceId,target:{kind:'slide',slideIndex:1}}))
 const png=PNG.sync.write({width:1,height:1,data:Buffer.from([255,0,0,255])}).toString('base64')
 assert.equal(await api.copySlides({slideIndexes:[1],cut:true,pngs:[png]}),true)
 assert.ok(await api.deleteSlide(1))
 await other.api.openPptx(960)
 assert.equal((await other.api.pasteSlide({afterIndex:0,fitWidthPx:960})).count,1)
 const added=await api.pasteSlide({afterIndex:0,fitWidthPx:960})
 assert.equal(added.order[1],originalPath)
 const targets=async()=>(await api.getSlideLinks(0)).map(link=>link.target)
 assert.deepEqual(await targets(),[{kind:'slide',slideIndex:1}])
 const repasted=await api.repasteSlide({mode:'source',fitWidthPx:960})
 assert.equal(repasted.order[1],originalPath)
 const picture=await api.repasteSlide({mode:'picture',fitWidthPx:960})
 assert.equal(picture.order.length,1)
 assert.equal((await api.pasteSlide({afterIndex:0,fitWidthPx:960})).order[1],originalPath)
 assert.equal((await api.undo()).length,1)
 assert.equal((await api.pasteSlide({afterIndex:0,fitWidthPx:960})).order[1],originalPath)
 const extra=await api.pasteSlide({afterIndex:1,fitWidthPx:960})
 assert.notEqual(extra.order[2],originalPath)
 assert.deepEqual(await targets(),[{kind:'slide',slideIndex:1}])
 const saved=await slides.exportDraft(token,fileId,{revision,editorId,leaseEpoch:1,generation:10})
 const reopened=await openIsolatedPptxSession({fileId:'cut-reopen',revision,bytes:saved.bytes},{unsafeTestOnly:true})
 t.after(()=>reopened.close())
 assert.deepEqual((await reopened.links(0,0)).map(link=>link.target),[{kind:'slide',slideIndex:1}])
})

test('PPTX reads existing footer, transition and advance time from the pinned deck',async t=>{
 const pkg=await JSZip.loadAsync(await bytes())
 const part='ppt/slides/slide1.xml'
 const xml=await pkg.file(part).async('string')
 const footer='<p:sp><p:nvSpPr><p:cNvPr id="77" name="Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Keep this footer</a:t></a:r></a:p></p:txBody></p:sp>'
 pkg.file(part,xml.replace('</p:spTree>',footer+'</p:spTree>').replace('</p:sld>','<p:transition advTm="900"><p:fade/></p:transition></p:sld>'))
 const f=await fixture(t,()=>pkg.generateAsync({type:'nodebuffer'})),id=f.file.file.fileId
 const request={revision:f.file.file.revision,generation:0,...f.authority}
 const post=(method,input,headers=f.headers())=>f.app.inject({method:'POST',url:`/api/v1/files/${id}/slides/${method}`,headers,payload:input})
 assert.equal((await post('open',request)).statusCode,200)
 const initial=await post('slide-info',request)
 assert.equal(initial.statusCode,200,initial.body)
 const {shapeKeys,...first}=initial.json()[0]
 assert.ok(shapeKeys.some(key=>key.name==='Shape 3'&&key.spid===3))
 assert.deepEqual(first,{
  transition:'fade',timing:{advanceMs:900,narrationIds:[]},
  headerFooter:{footer:'Keep this footer',slideNum:false,date:null},
 })
 assert.equal((await post('slide-info',request,f.headers(f.bob.token))).statusCode,404)
 const edit=await post('apply',{...request,ops:[{op:'setAdvanceTime',target:{slide:0},ms:1400}]})
 assert.equal(edit.statusCode,200,edit.body)
 assert.equal((await post('slide-info',request)).statusCode,409)
 const fresh=await post('slide-info',{...request,generation:edit.json().generation})
 assert.equal(fresh.json()[0].timing.advanceMs,1400)
})

test('PPTX ink is a saved editable stroke and an undoable page mutation',async t=>{
 const f=await fixture(t),id=f.file.file.fileId
 const request={revision:f.file.file.revision,generation:0,...f.authority}
 const post=(method,input)=>f.app.inject({method:'POST',url:`/api/v1/files/${id}/slides/${method}`,headers:f.headers(),payload:input})
 assert.equal((await post('open',request)).statusCode,200)
 const png=new PNG({width:2,height:2})
 png.data.fill(255)
 const inkPayload=JSON.stringify({v:1,tool:'pen',color:'000000',width:2,points:[[0,0],[1,1]]})
 const input={...request,mode:'ink',slide:0,ext:'png',bytesBase64:PNG.sync.write(png).toString('base64'),inkPayload,xPx:50,yPx:70,wPx:20,hPx:10,fitWidthPx:960}
 assert.equal((await post('media',{...input,inkPayload:'invalid'})).statusCode,400)
 const inserted=await post('media',input)
 assert.equal(inserted.statusCode,200,inserted.body)
 const insertedBody=inserted.json()
 const node=insertedBody.slide.nodes.find(node=>node.type==='picture'&&node.name?.startsWith('aislides-ink'))
 assert.ok(node)
 assert.equal(node.descr,inkPayload)
 assert.equal(insertedBody.history.canUndo,true)
 const undone=await post('undo',{...request,generation:insertedBody.generation})
 assert.equal(undone.statusCode,200,undone.body)
 assert.equal(undone.json().slides[0].nodes.some(node=>node.descr===inkPayload),false)
})
