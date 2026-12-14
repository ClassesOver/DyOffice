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
export function createFileChat(fileId:string,transport:AgentTransport,request:Request,postOnClose?:(path:string,body:unknown)=>void){
  const path='/api/v1/files/'+fileId+'/assistant-chat'
  const owner=new AbortController()
  const listeners=new Set<()=>void>(),threadListeners=new Set<()=>void>()
  const records=new Map<string,Stored>()
  let nextViewKey=0
  const makeThread=(id:number|null)=>({id,key:nextViewKey++,outbox:new Map<string,Message>(),reservedReplies:new Set<string>(),local:new Set<string>(),consumed:new WeakMap<object,Set<string>>()})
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
          for(const u of updates){
            if(u.role==='assistant'){
              if(u.state==='streaming')view.reservedReplies.add(u.turnId)
              else view.reservedReplies.delete(u.turnId)
            }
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
              if(!current.local.has(m.turnId)||!records.has(key(m)))changed=true
              records.set(key(m),m)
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
  const orderOf=(turnId:string)=>records.get(turnId+':user')?.order??records.get(turnId+':assistant')?.order
  function attach(view:Thread,turnId:string,loop:object,seq=0,last=''):FileChatTurn {
    const consumed=view.consumed
    const seen=consumed.get(loop)??new Set<string>()
    consumed.set(loop,seen);seen.add(turnId)
    const update=(text:string,state:Message['state'])=>put(view,{turnId,role:'assistant',text:bounded(text),state,seq:++seq})
    return {
      turnId,orderOf,
      consumedTurns:()=>[...seen],
      restoreConsumedTurns(ids){for(const id of ids)seen.add(id)},
      async history(signal,identifyUser){
        await refresh()
        if(signal?.aborted||closed||view!==current)return []
        const additions:AgentMessage[]=[]
        const ownOrder=orderOf(turnId)
        for(const user of [...records.values()].filter(m=>m.role==='user').sort((a,b)=>a.order-b.order)){
          if(ownOrder!==undefined&&user.order>=ownOrder)break
          const answer=records.get(user.turnId+':assistant')
          if(!seen.has(user.turnId)&&answer?.state==='done'&&answer.text){
            seen.add(user.turnId)
            const question:AgentMessage={role:'user',text:user.text}
            identifyUser?.(question,user.turnId)
            additions.push(question,{role:'assistant',text:answer.text})
          }
        }
        return additions
      },
      text(text){if(text!==last){last=text;update(text,'streaming')}},
      finish(text,failed){update(text||last,failed?'failed':'done');void refresh()},
    }
  }
  function start(message:VisibleChatMessage,loop:object):FileChatTurn {
    const turnId=message.turnId??crypto.randomUUID()
    const view=current
    if(!message.renderFromTranscript)view.local.add(turnId)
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
    current.reservedReplies.add(turnId)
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
  function hasPendingReply(){
    for(const view of pending)for(const message of view.outbox.values()){
      if(message.role==='assistant'&&message.state!=='streaming')return true
    }
    return false
  }
  function hasReplyWithoutFallback(){
    if(closed)return false
    let replyBytes=0
    for(const view of pending)for(const message of view.outbox.values()){
      if(message.role!=='assistant'||message.state!=='done')continue
      // Unload can only finalize reserved replies, and their UTF-16LE bodies
      // share the keepalive budget. A reservation alone isn't sufficient.
      if(!postOnClose||verifyBeforeWrite||view.id===null||!view.reservedReplies.has(message.turnId))return true
      replyBytes+=2*message.text.length
      if(replyBytes>64*1024)return true
    }
    return false
  }
  async function flushCompletedReplies(){
    if(closed||!hasPendingReply())return true
    await refresh()
    return !closed&&!hasPendingReply()
  }
  function dispose(){
    if(!closed&&!verifyBeforeWrite&&postOnClose){
      for(const view of pending){
        if(view.id===null)continue
        const updates=[]
        for(const message of view.outbox.values()){
          if(message.role!=='assistant')continue
          const {turnId,state,seq}=message
          if(state==='failed')updates.push({turnId,role:message.role,state,seq})
          if(state==='done'){
            // UTF-16LE fits even a 24,000-code-unit reply within the browser's 64 KiB keepalive budget.
            const bytes=new DataView(new ArrayBuffer(2*message.text.length))
            for(let i=0;i<message.text.length;i++)bytes.setUint16(2*i,message.text.charCodeAt(i),true)
            postOnClose(path+'/'+turnId+'/complete?thread='+view.id+'&seq='+seq,new Blob([bytes.buffer]))
          }
        }
        // A resumable turn may still be running on another device.
        for(let index=0;index<updates.length;index+=8){
          postOnClose(path,{thread:view.id,after:Number.MAX_SAFE_INTEGER,updates:updates.slice(index,index+8)})
        }
      }
    }
    unbind();closed=true;clearTimeout(timer);owner.abort()
    pending.clear();switches.length=0;listeners.clear();threadListeners.clear()
  }
  const unbind=bindFileChat(transport,start)
  void refresh()
  return {resume,reset,orderOf,viewKey:()=>current.key,onThreadChange(listener:()=>void){threadListeners.add(listener);return ()=>{threadListeners.delete(listener)}},read:()=>remote,subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}},
    flushCompletedReplies,hasReplyWithoutFallback,dispose}
}
