import {useLayoutEffect,useMemo,useState,useSyncExternalStore} from 'react'
import {AgentLoop,type AgentTransport} from '@genoffice/agent-core'
import {AiComposer,type AssistantWorkspace} from '@genoffice/ui'
import type {createFileChat} from './file-chat'

/** A device without the document's edit lease can still reply in its Office thread. */
export function FileChatComposer({chat,transport,workspace,getLanguage}:{
  chat:ReturnType<typeof createFileChat>
  transport:AgentTransport
  workspace:Pick<AssistantWorkspace,'isOffice'|'submit'>
  getLanguage:()=>'en'|'zh'
}){
  const [input,setInput]=useState<{draft:string;unsaved:string[]}>({draft:'',unsaved:[]})
  const {draft,unsaved}=input
  const setDraft=(draft:string)=>setInput(current=>({...current,draft}))
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const view=useSyncExternalStore(chat.subscribe,chat.viewKey)
  const loop=useMemo(()=>new AgentLoop({
    transport,
    skill:{id:'file-conversation',systemPrompt:'Continue the conversation using its messages. This device has no document editing lease or document tools.',tools:[],
      executeTool(){throw new Error('No document tools are available in this view.')}},
    events:{onDone:()=>setBusy(false),onError:message=>{setError(message);setBusy(false)}},
  }),[transport,chat])
  useLayoutEffect(()=>{
    setBusy(false);setError('')
    setInput(current=>({...current,unsaved:[]}))
    let active=true
    const unsubscribe=chat.onQuestionRejected(loop,text=>{
      if(!active||chat.viewKey()!==view)return
      setInput(current=>current.draft
        ? {...current,unsaved:[...current.unsaved,text]}
        : {...current,draft:text})
    })
    return ()=>{active=false;unsubscribe();loop.reset()}
  },[chat,loop,view])
  async function send(){
    const text=draft.trim()
    if(!text||busy||loop.busy)return
    setError('')
    if(!workspace.isOffice()){
      setBusy(true)
      try{if(await workspace.submit(text,false)==='sent')setDraft('')}
      finally{setBusy(false)}
      return
    }
    if(chat.historyFull())return
    setBusy(true);setDraft('')
    loop.run(text,undefined,undefined,{text,renderFromTranscript:true})
  }
  const zh=getLanguage()==='zh'
  return <div className="ai-composer">
    {error&&<p role="alert">{error}</p>}
    {unsaved.length>0&&<div role="status" className="ai-chat-history-full">
      {zh?'未保存的问题：':'Unsaved questions:'}
      {unsaved.map((text,index)=><p key={index} style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{text}</p>)}
    </div>}
    <AiComposer value={draft} busy={busy} onChange={setDraft} onSend={()=>void send()} onStop={()=>loop.cancel()}
      ariaLabel={zh?'消息':'Message'} placeholder={zh?'继续此对话…':'Continue this conversation…'}
      hintIdle="" hintBusy="" sendLabel={zh?'发送':'Send'} stopLabel={zh?'停止':'Stop'} iconOnly/>
  </div>
}
