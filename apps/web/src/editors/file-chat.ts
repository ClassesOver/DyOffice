import {bindFileChat,type AgentMessage,type AgentTransport,type FileChatTurn,type VisibleChatAttachment,type VisibleChatMessage} from '@genoffice/agent-core'

type Message={turnId:string;role:'user'|'assistant';text:string;seq:number;state:'streaming'|'done'|'failed';sender?:'dsh';attachments?:VisibleChatAttachment[]}
type Stored=Message&{order:number}
type Batch={thread:number;cursor:number;messages:Stored[];hasMore:boolean}
type Request=<T>(path:string,method:string,body:unknown,signal:AbortSignal)=>Promise<T>
const key=(m:Message)=>m.turnId+':'+m.role
const bounded=(text:string)=>text.replace(/\0/g,'').slice(0,24000).replace(/[\uD800-\uDBFF]$/u,'')

function temporaryVerificationFailure(cause: unknown): boolean {
  if (cause instanceof TypeError || (cause instanceof DOMException && ['NetworkError','TimeoutError'].includes(cause.name))) return true
  const status = (cause as {status?: number} | null)?.status
  return status === 408 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600)
}

/** The server owns the transcript. Only explicit foreground chat messages are
 * published; receiving messages never submits them to an editor or model. */
export function createFileChat(fileId:string,transport:AgentTransport,request:Request){
  const path='/api/v1/files/'+fileId+'/assistant-chat'
  const owner=new AbortController()
  const listeners=new Set<()=>void>(),threadListeners=new Set<()=>void>()
  const rejectedQuestions=new WeakMap<object,(text:string)=>void>()
  const records=new Map<string,Stored>()
  let nextViewKey=0
  const makeThread=(id:number|null)=>({id,key:nextViewKey++,outbox:new Map<string,Message>(),questions:new Map<string,()=>void>(),storedAssistant:new Set<string>(),local:new Set<string>(),consumed:new WeakMap<object,Set<string>>()})
  type Thread=ReturnType<typeof makeThread>
  let current=makeThread(null)
  const pending=new Set<Thread>()
  const switches:{from:Thread;to:Thread}[]=[]
  let cursor=0,closed=false,timer:ReturnType<typeof setTimeout>,active:Promise<void>|undefined
  let remote:Stored[]=[],verifyBeforeWrite=false,historyFull=false
  const canWriteMessage=(view:Thread,m:Message)=>!historyFull||m.role==='assistant'&&view.storedAssistant.has(m.turnId)
  const nextPending=()=>historyFull?[...pending].find(view=>[...view.outbox.values()].some(m=>canWriteMessage(view,m))):pending.values().next().value
  function clearHistory(){
    records.clear()
    cursor=0
    remote=[]
  }
  function refresh(){
    if(active)return active
    if(closed)return Promise.resolve()
    clearTimeout(timer)
    active=(async()=>{
      let changed=false
      const signal=AbortSignal.any([owner.signal,AbortSignal.timeout(5000)])
      try{
        for(;;){
          const next=switches[0]
          const view=next?.from??nextPending()??current
          const known=view.id!==null
          const canWrite=known&&!verifyBeforeWrite
          const queued=canWrite?[...view.outbox.values()].filter(m=>canWriteMessage(view,m)):[]
          // A fresh turn may exceed the file's history limit and roll back its
          // whole batch. Finish known existing replies separately in that case.
          const mayAddRows=queued.some(m=>m.role==='user'||!view.storedAssistant.has(m.turnId))
          const completions=mayAddRows?queued.filter(m=>m.role==='assistant'&&m.state!=='streaming'&&view.storedAssistant.has(m.turnId)):[]
          const updates=(completions.length?completions:queued).slice(0,8)
          const rotate=canWrite&&!!next&&!updates.length
          const batch=await request<Batch>(path,'POST',{
            thread:view.id,after:view===current?cursor:0,updates,...(rotate&&{newThread:true}),
          },signal)
          if(closed)return
          verifyBeforeWrite=false
          for(const u of updates){
            if(u.role==='assistant')view.storedAssistant.add(u.turnId)
            else view.questions.delete(u.turnId)
            if(view.outbox.get(key(u))===u)view.outbox.delete(key(u))
          }
          if(!view.outbox.size)pending.delete(view)
          // Each handle keeps the thread it started in, including after a reset or lost receipt.
          let received=view
          if(rotate){
            switches.shift()
            received=next.to
            // A retry may already be two switches behind. The queued messages
            // belong to our requested successor, even if the peer has moved on.
            received.id=view.id!+1
          }else if(!known){
            view.id=batch.thread
          }
          if(received===current&&received.id!==batch.thread){
            current=received=makeThread(batch.thread)
            clearHistory()
            changed=true
            for(const notify of threadListeners)notify()
          }
          if(received===current){
            for(const m of batch.messages){
              records.set(key(m),m)
              if(!current.local.has(m.turnId))changed=true
            }
            cursor=batch.cursor
            if(batch.hasMore)continue
          }
          if(received===current&&!nextPending()&&!switches.length)break
        }
      }catch(error){
        const failure=error as {code?:string;status?:number;cause?:unknown}|null
        if(!owner.signal.aborted&&failure?.code==='FILE_ASSISTANT_HISTORY_FULL'&&failure.status===413){
          changed ||= !historyFull
          historyFull=true
          // These user records will no longer be retried. Restore only the
          // originating read-only composer, not a different view or device.
          for(const view of pending){
            for(const reject of view.questions.values())reject()
            view.questions.clear()
          }
        }
        if(!owner.signal.aborted && (failure?.code==='stale_session'||[401,403,404].includes(failure?.status??0))){
          changed ||= remote.length>0
          clearHistory()
          if(failure?.code==='stale_session'&&temporaryVerificationFailure(failure.cause)){
            verifyBeforeWrite=true
          }else{
            closed=true
            changed ||= historyFull
            historyFull=false
            pending.clear()
            switches.length=0
          }
        }
      }finally{
        if(!owner.signal.aborted){
          if(changed){
            remote=[...records.values()].filter(m=>!current.local.has(m.turnId)).sort((a,b)=>a.order-b.order)
            for(const notify of listeners)notify()
          }
          active=undefined
          if(!closed)timer=setTimeout(refresh,700)
        }
      }
    })()
    return active
  }
  function put(view:Thread,message:Message){
    if(closed||!canWriteMessage(view,message)&&!view.outbox.has(key(message)))return
    view.outbox.set(key(message),message)
    pending.add(view)
  }
  function attach(view:Thread,turnId:string,loop:object,seq=0,last=''):FileChatTurn {
    const consumed=view.consumed
    const seen=consumed.get(loop)??new Set<string>()
    consumed.set(loop,seen);seen.add(turnId)
    const update=(text:string,state:Message['state'])=>put(view,{turnId,role:'assistant',text:bounded(text),state,seq:++seq})
    return {
      turnId,
      consumedTurns:()=>[...seen],
      restoreConsumedTurns(ids){for(const id of ids)seen.add(id)},
      async history(){
        await refresh()
        if(closed||view!==current)return []
        const additions:AgentMessage[]=[]
        for(const user of [...records.values()].filter(m=>m.role==='user').sort((a,b)=>a.order-b.order)){
          const answer=records.get(user.turnId+':assistant')
          if(!seen.has(user.turnId)&&answer?.state==='done'&&answer.text){
            seen.add(user.turnId)
            additions.push({role:'user',text:user.text},{role:'assistant',text:answer.text})
          }
        }
        return additions
      },
      text(text){if(text!==last){last=text;update(text,'streaming')}},
      finish(text,failed){update(text||last,failed?'failed':'done');void refresh()},
    }
  }
  function start(message:VisibleChatMessage,loop:object):FileChatTurn {
    const turnId=crypto.randomUUID()
    const view=current
    if(!message.renderFromTranscript)view.local.add(turnId)
    else{
      const reject=rejectedQuestions.get(loop)
      if(reject)view.questions.set(turnId,()=>reject(message.text))
    }
    const attachments=message.attachments?.slice(0,20).map(({name,ext,sizeBytes})=>({
      name:name.replace(/\0/g,'').slice(0,255).replace(/[\uD800-\uDBFF]$/u,''),ext,sizeBytes,
    })).filter(a=>a.name&&/^[a-z0-9]{1,12}$/.test(a.ext)&&Number.isSafeInteger(a.sizeBytes)&&a.sizeBytes>0&&a.sizeBytes<=50*1024*1024)
    put(view,{turnId,role:'user',state:'done',seq:0,text:bounded(message.text),...(message.sender&&{sender:message.sender}),...(attachments?.length&&{attachments})})
    put(view,{turnId,role:'assistant',state:'streaming',seq:1,text:''})
    return attach(view,turnId,loop,1)
  }
  async function resume(turnId:string,loop:object){
    await refresh()
    const user=records.get(turnId+':user'), answer=records.get(turnId+':assistant')
    if(closed||!user||user.sender||answer?.state!=='streaming')return
    current.storedAssistant.add(turnId)
    return attach(current,turnId,loop,answer.seq,answer.text)
  }
  function reset(){
    if(closed)return
    const from=current
    current=makeThread(null)
    switches.push({from,to:current})
    clearHistory()
    for(const notify of listeners)notify()
    void refresh()
  }
  const unbind=bindFileChat(transport,start)
  void refresh()
  return {resume,reset,onQuestionRejected(loop:object,listener:(text:string)=>void){
    rejectedQuestions.set(loop,listener)
    return ()=>{if(rejectedQuestions.get(loop)===listener)rejectedQuestions.delete(loop)}
  },historyFull:()=>historyFull,viewKey:()=>current.key,onThreadChange(listener:()=>void){threadListeners.add(listener);return ()=>{threadListeners.delete(listener)}},read:()=>remote,subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}},
    dispose(){unbind();closed=true;clearTimeout(timer);owner.abort();pending.clear();switches.length=0;listeners.clear();threadListeners.clear()}}
}
