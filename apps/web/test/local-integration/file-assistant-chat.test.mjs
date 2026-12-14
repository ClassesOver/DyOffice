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

test('independent device logins follow one document thread across a new chat and reload',async t=>{
  const f=await fileFixture(t)
  const {file:{fileId}}=await importFile(f,f.alice.token,await docxBytes())
  const phone=(await f.sessions.login('alice',password)).token
  const csrf=createCsrfService({db:f.db,deploymentId:f.deploymentId,origin,key:f.csrfKey})
  const sync=async(token,body)=>{
    const res=await f.app.inject({method:'POST',url:'/api/v1/files/'+fileId+'/assistant-chat',
      headers:{origin,cookie:SESSION_COOKIE+'='+token,'x-csrf-token':csrf.sessionToken(token)},payload:body})
    assert.equal(res.statusCode,200,res.body)
    return res.json()
  }
  const ask=text=>({turnId:randomUUID(),role:'user',state:'done',seq:0,text})
  const old=ask('First question')
  await sync(f.alice.token,{updates:[old]}) // A conversation created before thread-aware clients.
  const opened=await sync(phone,{thread:null})
  assert.deepEqual(opened.messages.map(m=>m.text),[old.text])
  assert.equal(typeof opened.thread,'number')
  const [desktopReset,phoneReset]=await Promise.all([f.alice.token,phone].map(token=>sync(token,{thread:opened.thread,newThread:true})))
  assert.notEqual(desktopReset.thread,opened.thread)
  assert.deepEqual(desktopReset,phoneReset)
  assert.deepEqual(desktopReset.messages,[])
  const followup=ask('Question on phone')
  await sync(phone,{thread:phoneReset.thread,updates:[followup]})
  await assert.rejects(f.files.syncAssistantChat(phone,fileId,{thread:opened.thread,updates:[{...followup,role:'assistant',seq:1,text:'Wrong thread'}]}),
    error=>error.statusCode===409)
  const stale=await sync(f.alice.token,{thread:opened.thread,after:opened.cursor,updates:[{...old,role:'assistant',seq:1,text:'Late answer'}]})
  assert.equal(stale.thread,phoneReset.thread)
  assert.deepEqual(stale.messages.map(m=>m.text),[followup.text])
  const reopened=await sync(f.alice.token,{thread:null})
  assert.deepEqual(reopened,stale)
  const legacy=await sync(f.alice.token,{})
  assert.deepEqual(legacy.messages.map(m=>m.text),[old.text,'Late answer'])
})

test('two editor loops alternate follow-ups on one thread and both drop the old context when it switches',async t=>{
  const f=await fileFixture(t)
  const {file:{fileId}}=await importFile(f,f.alice.token,await docxBytes())
  const second=(await f.sessions.login('alice',password)).token
  const open=async token=>{
    const bound=await createLocalShellClient(async(url,init)=>{
      const reply=await f.app.inject({url,method:init.method,payload:init.body,headers:{...init.headers,origin,cookie:SESSION_COOKIE+'='+token}})
      return new Response(reply.body,{status:reply.statusCode})
    }).bindSession()
    const requests=[]
    let completion
    const transport={stream(request,callbacks){
      requests.push(request.messages.map(m=>m.text))
      queueMicrotask(()=>{callbacks.onDelta('Reply to '+request.messages.at(-1).text);callbacks.onDone()})
      return {cancel(){}}
    }}
    const loop=new AgentLoop({transport,skill:{id:'office',systemPrompt:'',tools:[],executeTool:assert.fail},
      events:{onDone:result=>completion.resolve(result),onError:err=>completion.reject(err)}})
    const chat=createFileChat(fileId,transport,bound.request)
    const poll=()=>chat.resume('absent',{})
    t.after(()=>chat.dispose())
    await poll()
    return {chat,loop,requests,poll,async ask(text){
      completion=Promise.withResolvers()
      loop.run(text,undefined,undefined,{text})
      await completion.promise
      await poll()
      return requests.at(-1)
    }}
  }
  const pc=await open(f.alice.token),mobile=await open(second)
  assert.deepEqual(await pc.ask('Blue'),['Blue'])
  assert.deepEqual(await mobile.ask('Which color?'),['Blue','Reply to Blue','Which color?'])
  assert.deepEqual(await pc.ask('Again?'),['Blue','Reply to Blue','Which color?','Reply to Which color?','Again?'])
  mobile.chat.onThreadChange(()=>mobile.loop.reset())
  pc.chat.reset();pc.loop.reset()
  await pc.poll()
  assert.deepEqual(await pc.ask('Fresh'),['Fresh'])
  await mobile.poll()
  assert.deepEqual(mobile.chat.read().map(m=>m.text),['Fresh','Reply to Fresh'])
  assert.deepEqual(await mobile.ask('Continue'),['Fresh','Reply to Fresh','Continue'])
  const reopened=await open(second)
  assert.deepEqual(reopened.chat.read().map(m=>m.text),['Fresh','Reply to Fresh','Continue','Reply to Continue'])
  assert.equal(pc.requests.length+mobile.requests.length,5)
  assert.equal(reopened.requests.length,0)
})

test('an unload interruption preserves the last shared text and leaves a concurrent device turn running',async t=>{
  const f=await fileFixture(t)
  const {file:{fileId}}=await importFile(f,f.alice.token,await docxBytes())
  const phone=(await f.sessions.login('alice',password)).token
  const sync=(token,updates)=>f.files.syncAssistantChat(token,fileId,{thread:0,updates})
  const start=text=>{
    const turnId=randomUUID()
    return [{turnId,role:'user',state:'done',seq:0,text:'Question'},
      {turnId,role:'assistant',state:'streaming',seq:3,text}]
  }
  const desktopTurn=start('中文段落'.repeat(6000)),phoneTurn=start('Phone is still answering')
  await Promise.all([sync(f.alice.token,desktopTurn),sync(phone,phoneTurn)])
  const interrupt={turnId:desktopTurn[0].turnId,role:'assistant',state:'failed',seq:4}
  await sync(f.alice.token,[interrupt])
  const reply=await sync(f.alice.token,[interrupt,{...interrupt,turnId:randomUUID()}])
  const states=reply.messages.filter(m=>m.role==='assistant').map(m=>[m.turnId,m.state,m.text])
  assert.equal(states.length,2)
  assert.deepEqual(states.find(([id])=>id===interrupt.turnId),[interrupt.turnId,'failed',desktopTurn[1].text])
  assert.deepEqual(states.find(([id])=>id===phoneTurn[0].turnId),[phoneTurn[0].turnId,'streaming',phoneTurn[1].text])
  await sync(phone,[{...phoneTurn[1],state:'done',seq:4,text:'Finished on phone'}])
  const done=await sync(phone,[{...interrupt,turnId:phoneTurn[0].turnId,seq:5}])
  const final=done.messages.find(m=>m.turnId===phoneTurn[0].turnId&&m.role==='assistant')
  assert.deepEqual([final.state,final.text],['done','Finished on phone'])
  for(const invalid of [{...interrupt,state:'done'},{...interrupt,role:'user'}]){
    assert.throws(()=>sync(phone,[invalid]),error=>error.statusCode===400)
  }
})

test('a closing editor commits a completed reply once to its original thread',async t=>{
  const f=await fileFixture(t)
  const {file:{fileId}}=await importFile(f,f.alice.token,await docxBytes())
  const token=f.alice.token,turnId=randomUUID()
  const csrf=createCsrfService({db:f.db,deploymentId:f.deploymentId,origin,key:f.csrfKey})
  const finish=(id,bytes,seq=4,proof=csrf.sessionToken(token))=>f.app.inject({method:'POST',
    url:'/api/v1/files/'+fileId+'/assistant-chat/'+id+'/complete?thread=0&seq='+seq,
    headers:{origin,cookie:SESSION_COOKIE+'='+token,'x-csrf-token':proof,'content-type':'application/octet-stream'},payload:bytes})
  const sync=body=>f.files.syncAssistantChat(token,fileId,body)
  await sync({thread:0,updates:[{turnId,role:'user',state:'done',seq:0,text:'Question'},
    {turnId,role:'assistant',state:'streaming',seq:3,text:'Partial'}]})
  await sync({thread:0,newThread:true})
  const answer='文'.repeat(23998)+'🌐',bytes=Buffer.from(answer,'utf16le')
  assert.equal((await finish(turnId,bytes,4,'invalid')).statusCode,403)
  assert.equal((await finish(turnId,Buffer.alloc(1))).statusCode,400)
  assert.equal((await finish(turnId,Buffer.alloc(48002))).statusCode,413)
  assert.equal((await finish(randomUUID(),bytes)).statusCode,204)
  assert.equal((await finish(turnId,bytes)).statusCode,204)
  assert.equal((await finish(turnId,Buffer.from('late retry','utf16le'),5)).statusCode,204)
  const archived=(await sync({})).messages
  assert.equal(archived.length,2)
  assert.equal(archived[1].state,'done')
  assert.ok(archived[1].text===answer)
  assert.deepEqual((await sync({thread:null})).messages,[])

  const empty=randomUUID()
  await sync({thread:0,updates:[{turnId:empty,role:'user',state:'done',seq:0,text:'Another question'},
    {turnId:empty,role:'assistant',state:'streaming',seq:1,text:''}]})
  assert.equal((await finish(empty,Buffer.alloc(0))).statusCode,204)
  const last=(await sync({})).messages.at(-1)
  assert.deepEqual([last.turnId,last.state,last.text],[empty,'done',''])
})
