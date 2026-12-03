import {test} from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import {editorRouteAuth} from '../helpers/editor-route-auth.mjs'
import {createSlidesService} from '../../server/src/modules/slides/service.ts'
import {createSlidesSaveService} from '../../server/src/modules/slides/save.ts'
import {registerSlidesRoutes} from '../../server/src/modules/slides/routes.ts'
import {openIsolatedPptxSession} from '../../worker/src/native/pptx-session-host.ts'
const file='11111111-1111-4111-8111-111111111111',revision='22222222-2222-4222-8222-222222222222',editor='33333333-3333-4333-8333-333333333333'
const authority={editorId:editor,leaseEpoch:1},input={revision,generation:0,...authority}
function fixture(t){
 let current=revision,epoch=1,owner='a',applied=0,closed=0
 const files={openFile:async()=>({format:'pptx',file:{revision:current,sha256:'x'}}),download:async()=>({format:'pptx',bytes:new Uint8Array([1])})}
 const leases={renewLease:async(token,_file,a)=>{if(token!==owner||a.editorId!==editor||a.leaseEpoch!==epoch)throw Object.assign(Error('lost'),{statusCode:409})}}
 const handle={close(){closed++},outline:async()=>({size:{cx:1,cy:1}}),renderAll:async()=>[],apply:async()=>{applied++;return {generation:1,stateGeneration:1,transaction:{applied:true},records:[],created:[],slideIds:[],paths:[],canUndo:true,canRedo:false}},exportBytes:async generation=>({generation,bytes:Buffer.from('old draft')})}
 const s=createSlidesService({files,leases,host:{openSession:async()=>handle}});t.after(()=>s.closeAll())
 return {s,files,leases,applied:()=>applied,closed:()=>closed,takeover(){epoch++},newHead(){current='44444444-4444-4444-8444-444444444444';return current},otherSession(){owner='b'}}
}
test('real route accepts bridge open/slide bodies without optional fitWidthPx',async t=>{
 const app=Fastify();t.after(()=>app.close())
 const {token,headers,sessions,csrf}=editorRouteAuth(),calls=[]
 const read=async(...args)=>{calls.push(args.slice(0,3));return {ok:true}}
 registerSlidesRoutes(app,{open:read,slide:read},sessions,csrf)
 for(const [method,payload] of [['open',input],['slide',{...input,index:0}]]){
  const url=`/api/v1/files/${file}/slides/${method}`
  assert.equal((await app.inject({method:'POST',url,payload})).statusCode,401)
  const r=await app.inject({method:'POST',url,headers,payload})
  assert.equal(r.statusCode,200,r.body)
  assert.deepEqual(calls.at(-1),[token,file,payload])
 }
 assert.equal(calls.length,2)
})
test('missing or stale lease cannot mutate native state',async t=>{
 const f=fixture(t);await f.s.open('a',file,input)
 await assert.rejects(()=>f.s.apply('a',file,{revision,generation:0,ops:[]}),{statusCode:400})
 f.takeover();await assert.rejects(()=>f.s.apply('a',file,{...input,ops:[]}),{statusCode:409});assert.equal(f.applied(),0)
})
test('same file draft is not reused across authenticated sessions or lease epochs',async t=>{
 const f=fixture(t);await f.s.open('a',file,input);f.otherSession()
 await assert.rejects(()=>f.s.apply('b',file,{...input,ops:[]}),{statusCode:409});assert.equal(f.applied(),0)
 await f.s.open('b',file,input);assert.equal(f.closed(),1)
})
test('unrelated head movement invalidates stale pinned draft',async t=>{
 const f=fixture(t);await f.s.open('a',file,input);f.newHead()
 await assert.rejects(()=>f.s.apply('a',file,{...input,ops:[]}),{statusCode:409});assert.equal(f.applied(),0)
})
test('save rejects old session revision paired with a newer base before export/stage',async()=>{
 let work=0
 const save=createSlidesSaveService({files:{},leases:{renewLease:async()=>{}},revisions:{stageUpload:async()=>{work++}},sessions:{exportForSave:async()=>{work++}}})
 await assert.rejects(()=>save.prepare('a',file,{baseRevision:'44444444-4444-4444-8444-444444444444',...authority,request:{revision,generation:0}}),{statusCode:409});assert.equal(work,0)
})
test('ordinary fork is fail-closed by default rather than advertised as sandbox',async()=>{
 await assert.rejects(()=>openIsolatedPptxSession({fileId:file,revision,bytes:new Uint8Array([1])}),/PPTX_OS_ISOLATION_UNAVAILABLE/)
})
test('actual bridge request passes real Fastify open schema and sends lease identity',async t=>{
 const {createSlidesBridge}=await import('../../src/editors/slides-bridge.ts')
 const app=Fastify();t.after(()=>app.close());let received
 const {token,headers,sessions,csrf}=editorRouteAuth()
 registerSlidesRoutes(app,{open:async(...args)=>{received=args.slice(0,3);return {generation:0,dirty:false,slides:[],size:{cx:1,cy:1}}}},sessions,csrf)
 const host={getState:()=>({revision:{revision},name:'deck.pptx',lease:authority})}
 const bridge=createSlidesBridge(host,file,{language:'en',theme:'light'},{fetchImpl:async(url,options)=>{
  if(url==='/api/v1/auth/csrf')return Response.json({csrfToken:csrf.sessionToken(token)})
  const r=await app.inject({method:options.method,url,headers:{...options.headers,cookie:headers.cookie,origin:headers.origin},payload:options.body})
  return new Response(r.body,{status:r.statusCode,headers:r.headers})
 }})
 t.after(()=>bridge.dispose())
 await bridge.api.openPptx(1280)
 assert.deepEqual(received,[token,file,input])
})
test('lease lost during native work discards the draft and returns no success',async t=>{
 let release,entered,closed=0,epoch=1
 const gate=new Promise(r=>release=r),start=new Promise(r=>entered=r)
 const handle={close(){closed++},outline:async()=>({size:{cx:1,cy:1}}),renderAll:async()=>[],apply:async()=>{entered();await gate;return {generation:1,stateGeneration:1,transaction:{applied:true},records:[],slideIds:[],paths:[],created:[]}}}
 const s=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision}}),download:async()=>({format:'pptx',bytes:new Uint8Array([1])})},leases:{renewLease:async(_t,_f,a)=>{if(a.leaseEpoch!==epoch)throw Object.assign(Error(),{statusCode:409})}},host:{openSession:async()=>handle}});t.after(()=>s.closeAll())
 await s.open('a',file,input);const pending=s.apply('a',file,{...input,ops:[]});await start;epoch=2;release()
 await assert.rejects(pending,{statusCode:409});assert.equal(closed,1)
})
test('deployment assembly rejects incomplete slides configuration without File API',async()=>{
 const {buildLocalApp}=await import('../../server/src/app.ts')
 await assert.rejects(()=>buildLocalApp({origin:'https://office.test',slidesHost:{openSession(){throw Error('must not execute')}}}),/Cannot read properties|File API/)
 await assert.rejects(()=>buildLocalApp({origin:'https://office.test',nativeSlidesDirectory:'/tmp/test'}),/Cannot read properties|File API/)
})
test('delayed old-pin apply after own export commit cannot mutate or destroy live draft',async t=>{
 const {createHash}=await import('node:crypto');let head=revision,sha='original',applied=0,closed=0
 const bytes=Buffer.from('own-export'),handle={close(){closed++},outline:async()=>({size:{cx:1,cy:1}}),renderAll:async()=>[],exportBytes:async()=>({generation:0,bytes}),apply:async()=>{applied++;return {generation:1,stateGeneration:1,transaction:{applied:true},records:[],slideIds:[],paths:[],created:[]}}}
 const s=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision:head,sha256:sha}}),download:async()=>({format:'pptx',bytes:new Uint8Array([1])})},leases:{renewLease:async()=>{}},revisions:{verifyUploadCommit:async(_t,_f,p)=>{assert.equal(p.uploadId,'55555555-5555-4555-8555-555555555555')}},host:{openSession:async()=>handle}});t.after(()=>s.closeAll())
 await s.open('a',file,input);await s.exportForSave('a',file,input);await s.bindPreparedUpload('a',file,{...input,uploadId:'55555555-5555-4555-8555-555555555555'});head='44444444-4444-4444-8444-444444444444';sha=createHash('sha256').update(bytes).digest('hex')
 await assert.rejects(()=>s.apply('a',file,{...input,ops:[]}),{statusCode:409});assert.equal(applied,0);assert.equal(closed,0)
 await s.open('a',file,{...input,revision:head});assert.equal(closed,0)
})
test('save after undo adopts the exported state generation rather than IPC generation',async t=>{
 const {createHash}=await import('node:crypto');let head=revision,sha='original'
 const bytes=Buffer.from('undo-state'),handle={close(){},outline:async()=>({size:{cx:1,cy:1}}),renderAll:async()=>[],apply:async()=>({generation:1,stateGeneration:1,transaction:{applied:true},records:[],slideIds:[],paths:[],created:[]}),undo:async()=>({generation:2,stateGeneration:0,slides:[],canUndo:false,canRedo:true}),exportBytes:async()=>({generation:2,bytes})}
 const s=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision:head,sha256:sha}}),download:async()=>({format:'pptx',bytes:new Uint8Array([1])})},leases:{renewLease:async()=>{}},revisions:{verifyUploadCommit:async(_t,_f,p)=>{assert.equal(p.uploadId,'55555555-5555-4555-8555-555555555555')}},host:{openSession:async()=>handle}});t.after(()=>s.closeAll())
 await s.open('a',file,input);await s.apply('a',file,{...input,ops:[]});await s.undo('a',file,{...input,generation:1});await s.exportForSave('a',file,{...input,generation:2});await s.bindPreparedUpload('a',file,{...input,generation:2,uploadId:'55555555-5555-4555-8555-555555555555'})
 head='44444444-4444-4444-8444-444444444444';sha=createHash('sha256').update(bytes).digest('hex')
 assert.equal((await s.open('a',file,{...input,revision:head,generation:2})).dirty,false)
})
test('same-hash foreign revision is not adopted as this session commit',async t=>{
 const {createHash}=await import('node:crypto');let head=revision,sha='original',applied=0
 const bytes=Buffer.from('same bytes'),handle={close(){},outline:async()=>({size:{cx:1,cy:1}}),renderAll:async()=>[],exportBytes:async()=>({generation:0,bytes}),apply:async()=>{applied++;return {generation:1,stateGeneration:1,transaction:{applied:true},records:[],slideIds:[],paths:[],created:[]}}}
 const s=createSlidesService({files:{openFile:async()=>({format:'pptx',file:{revision:head,sha256:sha}}),download:async()=>({format:'pptx',bytes:new Uint8Array([1])})},leases:{renewLease:async()=>{}},revisions:{verifyUploadCommit:async()=>{throw Object.assign(Error('foreign'),{statusCode:409})}},host:{openSession:async()=>handle}});t.after(()=>s.closeAll())
 await s.open('a',file,input);await s.exportForSave('a',file,input);await s.bindPreparedUpload('a',file,{...input,uploadId:'55555555-5555-4555-8555-555555555555'})
 head='44444444-4444-4444-8444-444444444444';sha=createHash('sha256').update(bytes).digest('hex')
 await assert.rejects(()=>s.apply('a',file,{...input,revision:head,ops:[]}),{statusCode:409});assert.equal(applied,0)
})

test('slides apply separates picture bytes from the ordinary operation budget', async () => {
  const { assertApplySize } = await import('../../server/src/modules/slides/routes.ts')
  const big = 'x'.repeat(300 * 1024)
  assert.doesNotThrow(() => assertApplySize([{ op: 'addElement', text: 'small' }]))
  assert.doesNotThrow(() => assertApplySize([{ op: 'addPicture', bytes: big }, { op: 'addElement', text: 'Source: s' }]))
  const bullet={bullet:'blip',bulletImage:{ext:'png',base64:big}}
  assert.doesNotThrow(()=>assertApplySize([{op:'setText',paragraphs:[{runs:[{text:'Item'}],...bullet}]}]))
  assert.doesNotThrow(()=>assertApplySize([{op:'setParagraphFormat',format:bullet}]))
  for(const ops of [
    [{op:'setText',paragraphs:[{runs:[{text:big}],...bullet}]}],
    [{op:'setText',paragraphs:[{...bullet,bullet:'char'}]}],
    [{op:'setText',paragraphs:[{...bullet,bulletImage:{ext:'png',base64:'a'.repeat(7*1024*1024)}}]}],
  ])assert.throws(()=>assertApplySize(ops),{statusCode:413})
  for (const ops of [[{ op: 'addElement', text: big }], [{ op: 'addPicture', bytes: big }, { op: 'addPicture', bytes: 'y' }], [{ op: 'addPicture', bytes: big }, { op: 'a' }, { op: 'b' }]])
    assert.throws(() => assertApplySize(ops), error => error.statusCode === 413)
})

test('a displaced editor can download its own exact PPTX draft after another editor opens a newer head',async t=>{
 const f=fixture(t);await f.s.open('a',file,input)
 await f.s.apply('a',file,{...input,ops:[]})
 f.takeover();f.otherSession()
 const old={...input,generation:1}
 await assert.rejects(f.s.apply('a',file,{...old,ops:[]}),{statusCode:409})
 const head=f.newHead()
 await f.s.open('b',file,{...input,revision:head,leaseEpoch:2})
 assert.equal((await f.s.recoverDraft('a',file,old)).bytes.toString(),'old draft')
 await assert.rejects(f.s.recoverDraft('b',file,old),{statusCode:409})
 await assert.rejects(f.s.recoverDraft('a',file,{...old,generation:0}),{statusCode:409})
 await assert.rejects(f.s.exportForSave('a',file,old),{statusCode:409})
})

test('whole presentation timing batches may cover all 200 slides without raising the ordinary operation limit', async () => {
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const timing=Array.from({length:200},(_,slide)=>({op:'setAdvanceTime',target:{slide},ms:900}))
 assert.doesNotThrow(()=>assertApplySize(timing))
 assert.throws(()=>assertApplySize([...timing,timing[0]]),{statusCode:400})
 assert.throws(()=>assertApplySize([...timing.slice(0,100),{op:'setNotes',target:{slide:0},text:'Note'}]),{statusCode:400})
})

test('large text selections share one format, slide and group; unrelated edits keep the normal batch limit',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const ops=Array.from({length:205},(_,i)=>({op:'setFont',target:{slide:0,el:'shape-'+i},group:'group-A',font:{bold:true}}))
 assert.doesNotThrow(()=>assertApplySize(ops,'per_op'))
 assert.throws(()=>assertApplySize(ops,'atomic'),{statusCode:400})
 for(const last of [
  {...ops.at(-1),target:{slide:1,el:'extra'}},
  {...ops.at(-1),group:'group-B'},
  {...ops.at(-1),font:{bold:false}},
  {...ops[0]},
  {op:'setNotes',target:{slide:0},text:'notes'},
 ])assert.throws(()=>assertApplySize([...ops.slice(0,-1),last],'per_op'),{statusCode:400})
 const font={fontFamily:'x'.repeat(256)}
 const oversized=Array.from({length:1000},(_,i)=>({...ops[0],font,target:{slide:0,el:'shape-'+i}}))
 assert.throws(()=>assertApplySize(oversized,'per_op'),{statusCode:413})
})

test('large background batches apply the same setting once per page in one transaction',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 for(const patch of [{kind:'solid',color:'#FF9988'},{kind:'gradient',from:'#112233',to:'#FFEEDD',angleDeg:45},{kind:'reset'},{kind:'graphics',hidden:true}]){
  const ops=Array.from({length:200},(_,slide)=>({op:'setBackground',target:{slide},...patch}))
  assert.doesNotThrow(()=>assertApplySize(ops))
  for(const last of [ops[0],{...ops.at(-1),kind:'image'},{...ops.at(-1),op:'setNotes'}])
   assert.throws(()=>assertApplySize([...ops.slice(0,-1),last]),{statusCode:400})
  assert.throws(()=>assertApplySize([...ops,ops[0]]),{statusCode:400})
  assert.throws(()=>assertApplySize(ops,'per_op'),{statusCode:400})
 }
})

test('whole-deck visibility batches address up to 200 distinct slides with one visibility setting',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const hide=Array.from({length:200},(_,slide)=>({op:'setHidden',target:{slide},hidden:true}))
 assert.doesNotThrow(()=>assertApplySize(hide))
 for(const last of [
  {...hide.at(-1),hidden:false},
  {...hide.at(-1),op:'deleteSlide'},
  {...hide.at(-1),target:{slide:0}},
 ])assert.throws(()=>assertApplySize([...hide.slice(0,-1),last]),{statusCode:400})
 assert.throws(()=>assertApplySize([...hide,{op:'setHidden',target:{slide:200},hidden:true}]),{statusCode:400})
})

test('large duplicate selections accept the atomic desktop copy order up to 100 sources',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const copy=slide=>({op:'duplicateSlide',target:{slide}})
 const move=(from,to)=>({op:'moveSlide',target:{slide:from},to})
 const batch=count=>[copy(count-1),...Array.from({length:count-1},(_,i)=>[copy(i),move(i+1,count+i)]).flat()]
 const ops=batch(100)
 assert.doesNotThrow(()=>assertApplySize(ops))
 assert.throws(()=>assertApplySize(ops,'per_op'),{statusCode:400})
 assert.throws(()=>assertApplySize(batch(101)),{statusCode:400})
 assert.throws(()=>assertApplySize([...ops.slice(0,-1),move(99,0)]),{statusCode:400})
 assert.throws(()=>assertApplySize([...ops.slice(0,-1),{op:'deleteSlide',target:{slide:0}}]),{statusCode:400})
})

test('large slide deletions require a descending atomic selection that can leave a page',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const drop=slide=>({op:'deleteSlide',target:{slide}})
 const selection=Array.from({length:199},(_,i)=>drop(199-i))
 assert.doesNotThrow(()=>assertApplySize(selection))
 assert.throws(()=>assertApplySize(selection,'per_op'),{statusCode:400})
 assert.throws(()=>assertApplySize([...selection,drop(0)]),{statusCode:400})
 for(const first of [drop(200),drop(198),drop(10),drop(198.5),{...drop(199),target:{slide:199,el:'shape'}},{op:'setHidden',target:{slide:199},hidden:true}]){
  assert.throws(()=>assertApplySize([first,...selection.slice(1)]),{statusCode:400})
 }
 assert.throws(()=>assertApplySize([...selection.slice(0,-1),drop(-1)]),{statusCode:400})
})

test('large thumbnail reorders accept the ordered atomic move steps for a 200-page deck',async()=>{
 const {assertApplySize}=await import('../../server/src/modules/slides/routes.ts')
 const move=(slide,to)=>({op:'moveSlide',target:{slide},to})
 const steps=Array.from({length:199},(_,to)=>move(to+1,to))
 assert.doesNotThrow(()=>assertApplySize(steps))
 assert.throws(()=>assertApplySize(steps,'per_op'),{statusCode:400})
 assert.throws(()=>assertApplySize([...steps,move(200,199)]),{statusCode:400})
 for(const last of [move(199,197),move(198,198),move(200,198),move(199,198.5),
  {...move(199,198),target:{slide:199,el:'shape'}},{op:'deleteSlide',target:{slide:199}}]){
  assert.throws(()=>assertApplySize([...steps.slice(0,-1),last]),{statusCode:400})
 }
})
