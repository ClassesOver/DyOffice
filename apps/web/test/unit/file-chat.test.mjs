import test from 'node:test'
import assert from 'node:assert/strict'
import {startFileChat} from '../../../../packages/agent-core/src/file-chat.ts'
import {createFileChat} from '../../src/editors/file-chat.ts'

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

test('reopening file chat restores empty text attachments alongside nonempty files',async t=>{
  const server=transcript(),transport={}
  const local=createFileChat('file',transport,server.request)
  t.after(()=>local.dispose())
  const attachments=[{name:'空白.md',ext:'md',sizeBytes:0},{name:'notes.txt',ext:'txt',sizeBytes:4}]
  const turn=startFileChat(transport,{text:'Read the notes',attachments:[...attachments,{name:'invalid.pdf',ext:'pdf',sizeBytes:0}]},{})
  await turn.history()
  const reopened=createFileChat('file',{},server.request)
  t.after(()=>reopened.dispose())
  await reopened.resume(turn.turnId,{})
  assert.deepEqual(reopened.read().find(message=>message.role==='user').attachments,attachments)
})

test('bounded file history keeps the final answer after a long tool preamble',async t=>{
  const server=transcript(),transport={}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const turn=startFileChat(transport,{text:'Review'},{})
  turn.text('a'.repeat(23990)+'😀'.repeat(10))
  turn.endSegment()
  turn.text('Final')
  turn.finish('Final answer',false)
  const next=startFileChat(transport,{text:'Continue'},{})
  const answer=(await next.history()).at(-1).text
  assert.ok(answer.length<=24000)
  assert.ok(answer.isWellFormed())
  assert.ok(answer.endsWith('\n\nFinal answer'))
})

test('an incomplete reply retains its completion notice at the transcript limit',async t=>{
  const server=transcript(),transport={}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const turn=startFileChat(transport,{text:'Review'},{})
  turn.finish('😀'.repeat(13000),true,'Step limit reached.')
  await turn.history()
  const reopened=createFileChat('file',{},server.request)
  t.after(()=>reopened.dispose())
  await reopened.resume(turn.turnId,{})
  const answer=reopened.read().find(message=>message.role==='assistant')
  assert.equal(answer.state,'failed')
  assert.ok(answer.text.length<=24000&&answer.text.isWellFormed())
  assert.ok(answer.text.endsWith('\n\nStep limit reached.'))
})

test('stopped turns retain partial text without entering shared model history',async t=>{
  const server=transcript(),transport={}
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const turn=startFileChat(transport,{text:'Review'}, {})
  turn.text('Opening notes')
  turn.endSegment()
  turn.text('Partial reply')
  turn.stop('')
  await turn.history()
  const otherTransport={},other=createFileChat('file',otherTransport,server.request)
  t.after(()=>other.dispose())
  assert.equal(await other.resume(turn.turnId,{}),undefined)
  const reply=other.read().find(message=>message.role==='assistant')
  assert.equal(reply.state,'stopped')
  assert.equal(reply.text,'Opening notes\n\nPartial reply')
  assert.deepEqual(await startFileChat(otherTransport,{text:'New question'},{}).history(),[])
})

test('a completed blank reply remains visible in file history and is skipped in model history',async t=>{
  const server=transcript(),transport={}
  server.add('Empty answer','  \n')
  server.add('Answered','A real answer')
  const chat=createFileChat('file',transport,server.request)
  t.after(()=>chat.dispose())
  const turn=startFileChat(transport,{text:'Follow up'},{})
  assert.deepEqual(texts(await turn.history()),['Answered','A real answer'])
  assert.equal(chat.read().find(m=>m.turnId==='Empty answer'&&m.role==='assistant').state,'done')
})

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
