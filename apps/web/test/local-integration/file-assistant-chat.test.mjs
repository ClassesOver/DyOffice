import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {AgentLoop} from '../../../../packages/agent-core/src/loop.ts'
import {createFileChat} from '../../src/editors/file-chat.ts'
import {createLocalShellClient} from '../../src/shell/local-client.ts'
import { docxBytes, fileFixture, importFile } from '../helpers/files.mjs'
import { password } from '../helpers/identity.mjs'
import { restrictedOrigin as origin } from '../helpers/restricted.mjs'
import { createCsrfService, SESSION_COOKIE } from '../../server/src/modules/auth/csrf.ts'

test('two authenticated sessions share a file conversation without replaying, reordering, or leaking other conversations',async t=>{
  const f=await fileFixture(t),bytes=await docxBytes()
  const {file:{fileId}}=await importFile(f,f.alice.token,bytes)
  const {file:{fileId:another}}=await importFile(f,f.alice.token,bytes)
  const peer=(await f.sessions.login('alice',password)).token
  const csrf=createCsrfService({db:f.db,deploymentId:f.deploymentId,origin,key:f.csrfKey})
  const post=(token,body,id=fileId,proof=csrf.sessionToken(token))=>f.app.inject({method:'POST',url:'/api/v1/files/'+id+'/assistant-chat',
    headers:{origin,cookie:SESSION_COOKIE+'='+token,'x-csrf-token':proof},payload:body})
  const turnId=randomUUID(),question={turnId,role:'user',sender:'dsh',text:'Hello',seq:0,state:'done'}
  const attachments=[{name:'季度报告.docx',ext:'docx',sizeBytes:20040}]
  const assistant={turnId,role:'assistant',text:'Working',seq:0,state:'streaming'}
  assert.equal((await post(f.alice.token,{updates:[question]},fileId,'invalid')).statusCode,403)
  assert.equal((await post(f.bob.token,{})).statusCode,404)
  assert.equal((await post(f.alice.token,{updates:[{...assistant,sender:'dsh'}]})).statusCode,400)
  assert.equal((await post(f.alice.token,{updates:[{...assistant,toolArguments:{private:true}}]})).statusCode,400)
  assert.equal((await post(f.alice.token,{updates:[{...assistant,attachments}]})).statusCode,400)
  const sent=await post(f.alice.token,{updates:[{...question,attachments},assistant]})
  assert.equal(sent.statusCode,200)
  const first=(await post(peer,{})).json()
  assert.deepEqual(first,sent.json())
  assert.deepEqual(first.messages.map(m=>m.role),['user','assistant'])
  assert.equal(first.messages[0].sender,'dsh')
  assert.deepEqual(first.messages[0].attachments,attachments)
  assert.equal((await post(peer,{},another)).json().messages.length,0)
  const final={...assistant,text:'Done',seq:2,state:'done'}
  const [one,two]=await Promise.all([post(f.alice.token,{updates:[final]}),post(peer,{updates:[{...assistant,seq:1,text:'Thinking'}]})])
  assert.equal(one.statusCode,200);assert.equal(two.statusCode,200)
  const delta=(await post(peer,{after:first.cursor})).json()
  assert.deepEqual(delta.messages,[{...final,order:first.messages[1].order}])
  assert.deepEqual((await post(peer,{after:delta.cursor,updates:[question,final,{...assistant,seq:8}]})).json(),{cursor:delta.cursor,hasMore:false,messages:[]})
  for(let i=0;i<4;i++)await post(f.alice.token,{updates:Array.from({length:8},()=>({...question,turnId:randomUUID()}))})
  const page1=(await post(peer,{})).json(),page2=(await post(peer,{after:page1.cursor})).json()
  assert.equal(page1.hasMore,true);assert.equal(page2.hasMore,false)
  assert.equal(new Set([...page1.messages,...page2.messages].map(m=>m.order)).size,34)
  await f.files.trashFile(f.alice.token,fileId)
  assert.equal((await post(peer,{})).statusCode,404)
  await f.files.purgeFile(f.alice.token,fileId)
  assert.equal((await post(peer,{})).statusCode,404)
})

for(const [fault,nextSession] of [['disconnect','original'],[503,'original'],['disconnect','replacement']])
 test(`chat sync recovers from proof ${fault} with the ${nextSession} session`,{timeout:15000},async t=>{
  const f=await fileFixture(t)
  const {file:{fileId}}=await importFile(f,f.alice.token,await docxBytes())
  const path='/api/v1/files/'+fileId+'/assistant-chat'
  const seed=randomUUID()
  const sync=updates=>f.files.syncAssistantChat(f.alice.token,fileId,{updates})
  await sync([{turnId:seed,role:'user',text:'Earlier question',state:'done',seq:0},
    {turnId:seed,role:'assistant',text:'Earlier answer',state:'done',seq:1}])
  let token=f.alice.token,offline=false,onNextPoll
  const attempts=[]
  const client=createLocalShellClient(async(url,init)=>{
    if(url.endsWith('/session-proof')&&offline){
      if(fault==='disconnect')throw new TypeError('Connection interrupted during verification')
      return Response.json({}, {status:fault})
    }
    if(url===path){attempts.push(JSON.parse(init.body).updates);onNextPoll?.()}
    const reply=await f.app.inject({url,method:init.method,payload:init.body,
      headers:{...init.headers,origin,cookie:SESSION_COOKIE+'='+token}})
    return new Response(reply.body,{status:reply.statusCode})
  })
  const started=Promise.withResolvers(),answer=Promise.withResolvers()
  let modelCalls=0
  const transport={stream(_request,callbacks){modelCalls++;started.resolve(callbacks);return {cancel(){}}}}
  const loop=new AgentLoop({transport,skill:{id:'office',systemPrompt:'',tools:[],executeTool:assert.fail},
    events:{onDone:answer.resolve,onError:answer.reject}})
  const bound=await client.bindSession()
  const chat=createFileChat(fileId,transport,bound.request)
  t.after(()=>chat.dispose())
  await chat.resume('absent',{})
  assert.deepEqual(chat.read().map(row=>row.text),['Earlier question','Earlier answer'])

  loop.run('New question',undefined,undefined,{text:'New question'})
  const stream=await started.promise
  const turnId=attempts.flat().find(row=>row.text==='New question').turnId
  offline=true
  stream.onDelta('Part')
  await chat.resume('absent',{})
  assert.deepEqual(chat.read(),[])
  assert.equal((await sync([])).messages.find(row=>row.turnId===turnId&&row.role==='assistant').text,'Part')
  const recovered=attempts.length
  stream.onDelta(' two')
  stream.onDone()
  assert.equal((await answer.promise).text,'Part two')
  await chat.resume('absent',{})
  assert.ok(attempts.length>recovered,'sync rechecks the session while the final reply is pending')
  offline=false
  if(nextSession==='replacement')token=f.bob.token
  const nextPoll=Promise.withResolvers()
  onNextPoll=nextPoll.resolve
  await nextPoll.promise
  await chat.resume('absent',{}) // Join the automatic poll, including any queued writes.

  const following=attempts.slice(recovered)
  assert.ok(following.length>0,'the editor must recheck the original session')
  assert.deepEqual(following[0],[],'confirm the original session before retrying queued writes')
  const rows=(await sync([])).messages.filter(row=>row.turnId===turnId)
  assert.equal(rows.length,2)
  assert.equal(modelCalls,1)
  if(nextSession==='original'){
    assert.deepEqual(rows.map(row=>[row.text,row.state]),[['New question','done'],['Part two','done']])
    assert.deepEqual(chat.read().map(row=>row.text),['Earlier question','Earlier answer'])
  }else{
    const requestsAfterRejection=attempts.length
    await chat.resume('absent',{})
    assert.equal(attempts.length,requestsAfterRejection)
    assert.deepEqual(chat.read(),[])
    assert.ok(following.every(updates=>updates.length===0))
    assert.equal(rows[1].state,'streaming')
    assert.equal(rows[1].text,'Part')
  }
})
