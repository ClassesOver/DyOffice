import {TEXT_ATTACHMENT_EXTENSIONS} from '../../../../packages/file-parse/src/text-extensions'
import {bindFileChat,type AgentMessage,type AgentTransport,type FileChatTurn,type VisibleChatAttachment,type VisibleChatMessage} from '@genoffice/agent-core'

type Message={turnId:string;role:'user'|'assistant';text:string;seq:number;state:'streaming'|'done'|'failed'|'stopped';sender?:'dsh';scope?:VisibleChatMessage['scope'];attachments?:VisibleChatAttachment[]}
type Stored=Message&{order:number}
type Batch={cursor:number;messages:Stored[];hasMore:boolean}
type Request=<T>(path:string,method:string,body:unknown,signal:AbortSignal)=>Promise<T>
const key=(m:Message)=>m.turnId+':'+m.role
const bounded=(text:string,limit=24000)=>text.replace(/\0/g,'').slice(0,limit).replace(/[\uD800-\uDBFF]$/u,'')

/** The server owns the transcript. Only explicit foreground chat messages are
 * published; receiving messages never submits them to an editor or model. */
export function createFileChat(fileId:string,transport:AgentTransport,request:Request){
  const path='/api/v1/files/'+fileId+'/assistant-chat'
  let conversation=new AbortController()
  const listeners=new Set<()=>void>()
  const records=new Map<string,Stored>(),outbox=new Map<string,Message>(),local=new Set<string>()
  const hidden=new Set<string>()
  const consumed=new WeakMap<object,Set<string>>()
  let cursor=0,closed=false,timer:ReturnType<typeof setTimeout>,active:Promise<void>|undefined
  let remote:Stored[]=[],hidePendingHistory=false
  function refresh(){
    if(active)return active
    if(closed)return Promise.resolve()
    clearTimeout(timer)
    active=(async()=>{
      let changed=false
      // A stalled history sync must not keep the Office turn from reaching the model.
      // Updates without a receipt stay queued for the next sync.
      const owner=conversation.signal
      const signal=AbortSignal.any([owner,AbortSignal.timeout(5000)])
      try{
        for(;;){
          const updates=Array.from(outbox.values()).slice(0,8)
          const batch=await request<Batch>(path,'POST',{after:cursor,updates},signal)
          if(closed||owner.aborted)return
          for(const u of updates)if(outbox.get(key(u))===u)outbox.delete(key(u))
          for(const m of batch.messages){
            // The reset snapshot can span multiple pages alongside new local turns.
            if(hidePendingHistory&&!local.has(m.turnId))hidden.add(m.turnId)
            if(hidden.has(m.turnId))continue
            records.set(key(m),m);if(!local.has(m.turnId))changed=true
          }
          if(!batch.hasMore)hidePendingHistory=false
          cursor=batch.cursor
          if(!batch.hasMore&&outbox.size===0)break
        }
      }catch(error){
        if(!owner.aborted&&((error as {code?:string}).code==='stale_session'||[401,403,404].includes((error as {status:number}).status))){
          closed=true;outbox.clear();records.clear();changed=true
        }
      }finally{
        if(!owner.aborted){
          if(changed){remote=[...records.values()].filter(m=>!local.has(m.turnId)).sort((a,b)=>a.order-b.order);for(const notify of listeners)notify()}
          active=undefined
          if(!closed)timer=setTimeout(refresh,700)
        }
      }
    })()
    return active
  }
  const put=(m:Message)=>{if(!closed)outbox.set(key(m),m)}
  function attach(turnId:string,loop:object,seq=0,last=''):FileChatTurn {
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
      put({turnId,role:'assistant',text:[answer,suffix].filter(Boolean).join('\n\n'),state,seq:++seq})
    }
    return {
      turnId,
      consumedTurns:()=>[...seen],
      restoreConsumedTurns(ids){for(const id of ids)seen.add(id)},
      async history(){
        await refresh()
        if(hidden.has(turnId))return []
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
    local.add(turnId)
    const attachments=message.attachments?.slice(0,20).map(({name,ext,sizeBytes})=>({
      name:name.replace(/\0/g,'').slice(0,255).replace(/[\uD800-\uDBFF]$/u,''),ext,sizeBytes,
    })).filter(a=>a.name&&/^[a-z0-9]{1,12}$/.test(a.ext)&&Number.isSafeInteger(a.sizeBytes)&&(a.sizeBytes>0||(a.sizeBytes===0&&TEXT_ATTACHMENT_EXTENSIONS.has(a.ext)))&&a.sizeBytes<=50*1024*1024)
    // Only the visible quote is part of the transcript; the model's selection context can be much larger.
    const quote=message.scope
    const cleanQuote=(value:string,limit:number)=>value.replace(/\0/g,'').slice(0,limit).replace(/[\uD800-\uDFFF]/gu,'�')
    const excerpt=quote?.text&&cleanQuote(quote.text,201)
    const scope=quote&&{label:cleanQuote(quote.label,255),...(excerpt&&{text:excerpt})}
    put({turnId,role:'user',state:'done',seq:0,text:bounded(message.text),...(scope?.label&&{scope}),...(message.sender&&{sender:message.sender}),...(attachments?.length&&{attachments})})
    put({turnId,role:'assistant',state:'streaming',seq:1,text:''})
    return attach(turnId,loop,1)
  }
  async function resume(turnId:string,loop:object){
    await refresh()
    const user=records.get(turnId+':user'), answer=records.get(turnId+':assistant')
    if(closed||!user||user.sender||answer?.state!=='streaming')return
    return attach(turnId,loop,answer.seq,answer.text)
  }
  function reset(){
    // An outstanding poll may already have read a snapshot from before the click.
    // Take a new one immediately; unacknowledged outbox entries can safely be retried.
    conversation.abort();conversation=new AbortController();active=undefined
    hidePendingHistory=true
    for(const m of records.values())hidden.add(m.turnId)
    for(const id of local)hidden.add(id)
    records.clear();remote=[]
    void refresh()
    for(const notify of listeners)notify()
  }
  const unbind=bindFileChat(transport,start)
  void refresh()
  return {resume,reset,read:()=>remote,subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}},
    dispose(){unbind();closed=true;clearTimeout(timer);conversation.abort();outbox.clear();listeners.clear()}}
}
