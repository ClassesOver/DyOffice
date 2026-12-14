import test from 'node:test'
import assert from 'node:assert/strict'
import {AgentLoop} from '../../../../packages/agent-core/src/loop.ts'
import {startFileChat} from '../../../../packages/agent-core/src/file-chat.ts'
import {createFileChat} from '../../src/editors/file-chat.ts'
import {createReadOnlyFileReply} from '../../src/editors/file-chat-reply.ts'

function transcript({gate,pageSize=32}={}){
  const rows=new Map()
  let revision=0,activeThread=0
  function write(message,thread=activeThread){
    const key=message.turnId+':'+message.role
    const order=rows.get(key)?.message.order??revision+1
    rows.set(key,{thread,revision:++revision,message:{...message,order}})
  }
  function add(turnId,answer,state='done'){
    write({turnId,role:'user',text:turnId,state:'done',seq:0})
    write({turnId,role:'assistant',text:answer,state,seq:1})
  }
  async function request(_path,_method,{thread,after,updates,newThread}){
    if(newThread&&thread===activeThread)activeThread++
    for(const message of updates)write(message,thread)
    if(thread!==activeThread)after=0
    const changes=[...rows.values()].filter(row=>row.thread===activeThread&&row.revision>after).sort((a,b)=>a.revision-b.revision)
    const page=changes.slice(0,pageSize)
    const result={thread:activeThread,cursor:page.at(-1)?.revision??after,hasMore:changes.length>page.length,messages:page.map(row=>row.message)}
    await gate
    return result
  }
  return {add,request,archived:()=>[...rows.values()].filter(row=>row.thread!==activeThread).map(row=>row.message)}
}
const texts=messages=>messages.map(message=>message.text)

test('reset hides earlier turns from the open page and model while preserving file history',async t=>{
  const server=transcript(),transport={}
  server.add('archived','partial','streaming')
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const old=await chat.resume('archived',{})
  assert.deepEqual(texts(chat.read()),['archived','partial'])
  const snapshots=[]
  chat.subscribe(()=>snapshots.push(texts(chat.read())))
  chat.reset()
  assert.deepEqual(snapshots.at(-1),[])
  old.finish('late archived reply',false)
  server.add('shared after reset','new shared reply')
  const fresh=startFileChat(transport,{text:'new local question'},{})
  assert.deepEqual(texts(await fresh.history()),['shared after reset','new shared reply'])
  assert.deepEqual(texts(chat.read()),['shared after reset','new shared reply'])
  fresh.finish('new local reply',false)
  const next=startFileChat(transport,{text:'follow up'},{})
  assert.deepEqual(texts(await next.history()),['shared after reset','new shared reply','new local question','new local reply'])
  chat.reset()
  assert.deepEqual(chat.read(),[])
  assert.deepEqual(await startFileChat(transport,{text:'second reset'},{}).history(),[])
  chat.dispose()
  const reopened=createFileChat('file',{},server.request)
  t.after(()=>reopened.dispose())
  await reopened.resume('archived',{})
  assert.ok(!texts(reopened.read()).includes('late archived reply'))
  assert.ok(texts(server.archived()).includes('late archived reply'))
})

test('reset during paged restoration keeps only turns started locally after reset',async t=>{
  const loading=Promise.withResolvers(),server=transcript({gate:loading.promise,pageSize:1}),transport={}
  server.add('before open','late history')
  server.add('pending before open','','streaming')
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const resuming=chat.resume('pending before open',{})
  const previous=startFileChat(transport,{text:'before reset'},{}),oldHistory=previous.history()
  chat.reset()
  previous.finish('old async reply',false)
  const next=startFileChat(transport,{text:'after reset'},{})
  next.finish('keep this reply',false)
  const following=startFileChat(transport,{text:'after reset follow up'},{}),history=following.history()
  loading.resolve()
  assert.deepEqual(await oldHistory,[])
  assert.equal(await resuming,undefined)
  assert.deepEqual(chat.read(),[])
  assert.deepEqual(texts(await history),['after reset','keep this reply'])
})

test('a previously started poll cannot restore a pre-reset turn that was not rendered yet',async t=>{
  const server=transcript(),transport={}
  let gate
  const chat=createFileChat('file',transport,async(...args)=>{
    const snapshot=await server.request(...args)
    await gate
    return snapshot
  })
  t.after(()=>chat.dispose())
  await chat.resume('absent',{})
  const pending=Promise.withResolvers()
  gate=pending.promise
  server.add('arrived before reset','old reply')
  const poll=chat.resume('absent',{})
  chat.reset()
  const next=startFileChat(transport,{text:'fresh start'},{}),history=next.history()
  pending.resolve()
  await poll
  assert.deepEqual(chat.read(),[])
  assert.deepEqual(await history,[])
})

test('reset fences remote turns written between polls',async t=>{
  const server=transcript(),transport={}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  await chat.resume('absent',{})
  server.add('between polls','completed before reset')
  chat.reset()
  server.add('after boundary','keep this')
  const fresh=startFileChat(transport,{text:'fresh start'},{})
  assert.deepEqual(texts(await fresh.history()),['after boundary','keep this'])
})

test('reset takes a fresh snapshot even when an older poll is still in flight',async t=>{
  const server=transcript(),transport={},pending=Promise.withResolvers()
  let delayNext=false
  const chat=createFileChat('file',transport,async(...args)=>{
    const snapshot=server.request(...args)
    if(delayNext){delayNext=false;await pending.promise}
    return snapshot
  })
  t.after(()=>chat.dispose())
  await chat.resume('absent',{})
  delayNext=true
  const poll=chat.resume('absent',{})
  server.add('before reset','old answer')
  chat.reset()
  pending.resolve()
  await poll
  server.add('after reset','new answer')
  const fresh=startFileChat(transport,{text:'fresh question'},{})
  assert.deepEqual(texts(await fresh.history()),['after reset','new answer'])
  assert.deepEqual(texts(chat.read()),['after reset','new answer'])
})

test('lost New chat acknowledgement cannot move queued messages into a later peer thread',async t=>{
  const server=transcript(),transport={}
  let loseRotation=true,switched=0
  const chat=createFileChat('file',transport,async(...args)=>{
    const response=await server.request(...args)
    if(args[2].newThread && loseRotation){
      loseRotation=false
      throw new TypeError('reply lost after commit')
    }
    return response
  })
  t.after(()=>chat.dispose())
  chat.onThreadChange(()=>{switched++})
  await chat.resume('absent',{})
  chat.reset()
  await chat.resume('absent',{})
  const queued=startFileChat(transport,{text:'belongs to first new thread'},{})
  await server.request('','POST',{thread:1,newThread:true,updates:[],after:0})
  server.add('latest question','latest answer')
  queued.finish('late reply',false)
  await chat.resume('absent',{})
  assert.equal(switched,1)
  assert.deepEqual(texts(chat.read()),['latest question','latest answer'])
  assert.ok(texts(server.archived()).includes('late reply'))
  assert.deepEqual(await queued.history(),[])
})

test('stopping during a shared history read leaves a peer reply available to the next turn',{timeout:5000},async t=>{
  const server=transcript(),peerTransport={},requests=[]
  const transport={stream(request,callbacks){
    requests.push(texts(request.messages))
    queueMicrotask(()=>{callbacks.onDelta('Final');callbacks.onDone()})
    return {cancel(){}}
  }}
  let gate
  const chat=createFileChat('file',transport,async(...args)=>{
    const response=await server.request(...args)
    if(gate){gate.started.resolve();await gate.release.promise}
    return response
  })
  const peer=createFileChat('file',peerTransport,server.request)
  t.after(()=>{chat.dispose();peer.dispose()})
  await Promise.all([chat.resume('absent',{}),peer.resume('absent',{})])
  const published=startFileChat(peerTransport,{text:'Peer question'},{})
  published.finish('Peer answer',false)
  await peer.resume('absent',{})
  let completion=Promise.withResolvers()
  const loop=new AgentLoop({transport,skill:{id:'office',systemPrompt:'',tools:[],executeTool:assert.fail},
    events:{onDone:value=>completion.resolve(value),onError:message=>completion.reject(Error(message))}})
  gate={started:Promise.withResolvers(),release:Promise.withResolvers()}
  loop.run('Withdrawn',undefined,undefined,{text:'Withdrawn'})
  await gate.started.promise
  loop.cancel()
  assert.equal((await completion.promise).cancelled,true)
  assert.deepEqual(requests,[])
  gate.release.resolve()
  gate=undefined
  await chat.resume('absent',{})
  completion=Promise.withResolvers()
  loop.run('Follow up',undefined,undefined,{text:'Follow up'})
  await completion.promise
  assert.deepEqual(requests,[['Peer question','Peer answer','Follow up']])
})

test('starting a new thread on another device stops a read-only reply in its original thread',{timeout:5000},async t=>{
  const server=transcript()
  let stream=Promise.withResolvers(),cancelled=0
  const transport={stream(request,callbacks){
    stream.resolve({request,callbacks})
    return {cancel(){cancelled++}}
  }}
  const chat=createFileChat('file',transport,server.request)
  const reply=createReadOnlyFileReply(chat,transport)
  t.after(()=>{reply.dispose();chat.dispose()})
  await chat.resume('absent',{})
  reply.send('Old question')
  const first=await stream.promise
  first.callbacks.onDelta('Partial reply')
  assert.equal(reply.read().busy,true)
  await server.request('','POST',{thread:0,newThread:true,updates:[],after:0})
  await chat.resume('absent',{})
  assert.equal(reply.read().busy,false)
  assert.equal(cancelled,1)
  first.callbacks.onDelta('Late text')
  first.callbacks.onDone()
  await chat.resume('absent',{})
  assert.deepEqual(server.archived().map(m=>[m.text,m.state]),[['Old question','done'],['Partial reply','failed']])
  assert.deepEqual(chat.read(),[])
  stream=Promise.withResolvers()
  reply.send('New question')
  const next=await stream.promise
  assert.deepEqual(texts(next.request.messages),['New question'])
  next.callbacks.onDelta('New answer')
  next.callbacks.onDone()
  await chat.resume('absent',{})
  assert.deepEqual(texts(chat.read()),['New question','New answer'])
})

test('a late peer answer precedes the complete local tool exchange on subsequent requests',async t=>{
  const server=transcript(),requests=[]
  const call={id:'lookup',name:'read_selection',input:{}}
  const transport={stream(request,callbacks){
    requests.push(structuredClone(request.messages))
    queueMicrotask(()=>{
      if(requests.length===1)callbacks.onToolCall(call)
      else callbacks.onDelta('Local answer')
      callbacks.onDone()
    })
    return {cancel(){}}
  }}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const peer='Same question'
  server.add(peer,'','streaming')
  let done=Promise.withResolvers()
  const loop=new AgentLoop({transport,skill:{id:'office',systemPrompt:'',tools:[{name:call.name,description:'Read',inputSchema:{}}],
    executeTool:()=>({output:'Selected text',summary:'Read selection'})},
    events:{onDone:()=>done.resolve(),onError:message=>done.reject(Error(message))}})
  loop.run('Same question with local skill',undefined,peer,{text:peer})
  await done.promise
  server.add(peer,'Peer answer')
  done=Promise.withResolvers()
  loop.run('Follow up',undefined,undefined,{text:'Follow up'})
  await done.promise
  const previous=requests[1]
  assert.deepEqual(requests[2],[
    {role:'user',text:peer},{role:'assistant',text:'Peer answer'},
    {role:'user',text:peer},...previous.slice(1),{role:'assistant',text:'Local answer'},
    {role:'user',text:'Follow up'},
  ])
  assert.deepEqual(previous[1].toolCalls,[call])
  assert.equal(previous[2].results[0].id,call.id)
})

test('a later question completed during paged sync first enters the following request',async t=>{
  const server=transcript(),transport={},loop={}
  let inject=true
  const chat=createFileChat('file',transport,async(path,method,body,signal)=>{
    const batch=await server.request(path,method,body,signal)
    if(inject&&body.updates.some(m=>m.text==='First')){
      inject=false
      server.add('Second','Peer answer')
      // The peer completed while the local client was restoring the next page.
      return {...batch,hasMore:true}
    }
    return batch
  })
  t.after(()=>chat.dispose())
  const first=startFileChat(transport,{text:'First'},loop)
  assert.deepEqual(await first.history(),[])
  first.finish('First answer',false)
  const next=startFileChat(transport,{text:'Third'},loop)
  assert.deepEqual(texts(await next.history()),['Second','Peer answer'])
})

test('a restored checkpoint keeps earlier questions in place when a peer finishes late',async t=>{
  const server=transcript(),requests=[]
  server.add('first','','streaming')
  server.add('second','Second answer')
  server.add('third','','streaming')
  const transport={stream(request,callbacks){
    requests.push(structuredClone(request.messages))
    queueMicrotask(()=>{callbacks.onDelta('Finished');callbacks.onDone()})
    return {cancel(){}}
  }}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  let done=Promise.withResolvers()
  const loop=new AgentLoop({allowHarnessResume:true,transport,skill:{id:'office',systemPrompt:'',tools:[],executeTool:assert.fail},
    events:{onDone:()=>done.resolve(),onError:message=>done.reject(Error(message))}})
  const call={id:'task',name:'delegate_agent_task',input:{}}
  const messages=[{role:'user',text:'second'},{role:'assistant',text:'Second answer'},
    {role:'user',text:'third'},{role:'assistant',text:'',toolCalls:[call]}]
  const checkpoint={chatTurnId:'third',chatUserAnchors:[[0,'second'],[2,'third']],consumedChatTurnIds:['second','third'],
    userIndex:2,turns:0,executedCalls:[],messages}
  const result={id:call.id,name:call.name,output:'Task result'}
  assert.equal(loop.resumeHarness(checkpoint,result,{chat:await chat.resume('third',loop),modelId:'fixture'}),true)
  await done.promise
  server.add('first','First answer')
  done=Promise.withResolvers()
  loop.run('Fourth',undefined,undefined,{text:'Fourth'})
  await done.promise
  assert.deepEqual(requests.at(-1),[
    {role:'user',text:'first'},{role:'assistant',text:'First answer'},...messages,
    {role:'tool',results:[result]},{role:'assistant',text:'Finished'},{role:'user',text:'Fourth'},
  ])
})

test('unload warns when reserved completed replies exceed the joint keepalive body budget',async t=>{
 const server=transcript(),transport={}
 let hold
 const chat=createFileChat('file',transport,async(...args)=>{
  await hold?.promise
  return server.request(...args)
 },()=>{})
 t.after(()=>{hold?.resolve();chat.dispose()})
 await chat.resume('none',{})
 const first=startFileChat(transport,{text:'first question'},{})
 const second=startFileChat(transport,{text:'second question'},{})
 first.text('streaming first');second.text('streaming second')
 await first.history()
 hold=Promise.withResolvers()
 first.finish('甲'.repeat(24000),false)
 assert.equal(chat.hasReplyWithoutFallback(),false,'one 48,000 byte reply fits')
 second.finish('乙'.repeat(8768),false)
 assert.equal(chat.hasReplyWithoutFallback(),false,'two replies totaling 65,536 bytes fit')
 second.finish('乙'.repeat(8769),false)
 assert.equal(chat.hasReplyWithoutFallback(),true,'65,538 bytes cannot be sent together')
 hold.resolve()
 assert.equal(await chat.flushCompletedReplies(),true)
 assert.equal(chat.hasReplyWithoutFallback(),false,'server acknowledgement clears the warning')
})
