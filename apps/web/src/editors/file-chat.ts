import {TEXT_ATTACHMENT_EXTENSIONS} from '../../../../packages/file-parse/src/text-extensions'
import {bindFileChat,type AgentMessage,type AgentTransport,type FileChatTurn,type VisibleChatAttachment,type VisibleChatMessage} from '@genoffice/agent-core'

type Message={turnId:string;role:'user'|'assistant';text:string;seq:number;state:'streaming'|'done'|'failed'|'stopped';sender?:'dsh';scope?:VisibleChatMessage['scope'];attachments?:VisibleChatAttachment[]}
type Stored=Message&{order:number}
type Batch={thread:number;cursor:number;messages:Stored[];hasMore:boolean}
type Request=<T>(path:string,method:string,body:unknown,signal:AbortSignal)=>Promise<T>
const key=(m:Message)=>m.turnId+':'+m.role
const bounded=(text:string,limit=24000)=>text.replace(/\0/g,'').slice(0,limit).replace(/[\uD800-\uDBFF]$/u,'')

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
  const records=new Map<string,Stored>()
  let nextViewKey=0
  const makeThread=(id:number|null)=>({id,key:nextViewKey++,outbox:new Map<string,Message>(),local:new Set<string>(),consumed:new WeakMap<object,Set<string>>()})
  type Thread=ReturnType<typeof makeThread>
  let current=makeThread(null)
  const pending=new Set<Thread>()
  const switches:{from:Thread;to:Thread}[]=[]
  let cursor=0,closed=false,timer:ReturnType<typeof setTimeout>,active:Promise<void>|undefined
  let remote:Stored[]=[],verifyBeforeWrite=false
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
          const view=next?.from??pending.values().next().value??current
          const known=view.id!==null
          const canWrite=known&&!verifyBeforeWrite
          const updates=canWrite?Array.from(view.outbox.values()).slice(0,8):[]
          const rotate=canWrite&&!!next&&!updates.length
          const batch=await request<Batch>(path,'POST',{
            thread:view.id,after:view===current?cursor:0,updates,...(rotate&&{newThread:true}),
          },signal)
          if(closed)return
          verifyBeforeWrite=false
          for(const u of updates)if(view.outbox.get(key(u))===u)view.outbox.delete(key(u))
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
          if(received===current&&!pending.size&&!switches.length)break
        }
      }catch(error){
        const failure=error as {code?:string;status?:number;cause?:unknown}|null
        if(!owner.signal.aborted && (failure?.code==='stale_session'||[401,403,404].includes(failure?.status??0))){
          changed ||= remote.length>0
          clearHistory()
          if(failure?.code==='stale_session'&&temporaryVerificationFailure(failure.cause)){
            verifyBeforeWrite=true
          }else{
            closed=true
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
    if(closed)return
    view.outbox.set(key(message),message)
    pending.add(view)
  }
  function attach(view:Thread,turnId:string,loop:object,seq=0,last=''):FileChatTurn {
    const consumed=view.consumed
    const seen=consumed.get(loop)??new Set<string>()
    consumed.set(loop,seen);seen.add(turnId)
    let earlier=''
    function transcript(text:string,limit:number){
      if(!earlier||!text)return bounded(text||earlier,limit)
      // Prioritize the current answer when the file transcript reaches its storage limit.
      const current=bounded(text,limit)
      const prefix=bounded(earlier,Math.max(0,limit-current.length-2))
      return prefix?prefix+'\n\n'+current:current
    }
    function update(text:string,state:Message['state'],notice=''){
      const suffix=bounded(notice)
      const answer=transcript(text,suffix?Math.max(0,24000-suffix.length-2):24000)
      put(view,{turnId,role:'assistant',text:[answer,suffix].filter(Boolean).join('\n\n'),state,seq:++seq})
    }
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
          if(!seen.has(user.turnId)&&answer?.state==='done'&&answer.text.trim()){
            seen.add(user.turnId)
            additions.push({role:'user',text:user.text},{role:'assistant',text:answer.text})
          }
        }
        return additions
      },
      text(text){if(text!==last){last=text;update(text,'streaming')}},
      endSegment(){earlier=transcript(last,24000);last=''},
      stop(text){update(text||last,'stopped');void refresh()},
      finish(text,failed,notice){update(text||last,failed?'failed':'done',notice);void refresh()},
    }
  }
  function start(message:VisibleChatMessage,loop:object):FileChatTurn {
    const turnId=crypto.randomUUID()
    const view=current
    if(!message.renderFromTranscript)view.local.add(turnId)
    const attachments=message.attachments?.slice(0,20).map(({name,ext,sizeBytes})=>({
      name:name.replace(/\0/g,'').slice(0,255).replace(/[\uD800-\uDBFF]$/u,''),ext,sizeBytes,
    })).filter(a=>a.name&&/^[a-z0-9]{1,12}$/.test(a.ext)&&Number.isSafeInteger(a.sizeBytes)&&(a.sizeBytes>0||(a.sizeBytes===0&&TEXT_ATTACHMENT_EXTENSIONS.has(a.ext)))&&a.sizeBytes<=50*1024*1024)
    // Only the visible quote is part of the transcript; the model's selection context can be much larger.
    const quote=message.scope
    const cleanQuote=(value:string,limit:number)=>value.replace(/\0/g,'').slice(0,limit).replace(/[\uD800-\uDFFF]/gu,'�')
    const excerpt=quote?.text&&cleanQuote(quote.text,201)
    const scope=quote&&{label:cleanQuote(quote.label,255),...(excerpt&&{text:excerpt})}
    put(view,{turnId,role:'user',state:'done',seq:0,text:bounded(message.text),...(scope?.label&&{scope}),...(message.sender&&{sender:message.sender}),...(attachments?.length&&{attachments})})
    put(view,{turnId,role:'assistant',state:'streaming',seq:1,text:''})
    return attach(view,turnId,loop,1)
  }
  async function resume(turnId:string,loop:object){
    await refresh()
    const user=records.get(turnId+':user'), answer=records.get(turnId+':assistant')
    if(closed||!user||user.sender||answer?.state!=='streaming')return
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
  return {resume,reset,viewKey:()=>current.key,onThreadChange(listener:()=>void){threadListeners.add(listener);return ()=>{threadListeners.delete(listener)}},read:()=>remote,subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}},
    dispose(){unbind();closed=true;clearTimeout(timer);owner.abort();pending.clear();switches.length=0;listeners.clear();threadListeners.clear()}}
}
