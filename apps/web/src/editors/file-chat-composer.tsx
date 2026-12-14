import {useState,useSyncExternalStore} from 'react'
import {AiComposer,type AssistantWorkspace} from '@genoffice/ui'
import type {createReadOnlyFileReply} from './file-chat-reply'

export function FileChatComposer({reply,workspace,getLanguage}:{
  reply:ReturnType<typeof createReadOnlyFileReply>
  workspace:Pick<AssistantWorkspace,'isOffice'|'submit'>
  getLanguage:()=>'en'|'zh'
}){
  const [draft,setDraft]=useState(''),[submitting,setSubmitting]=useState(false)
  const {busy,error}=useSyncExternalStore(reply.subscribe,reply.read)
  async function send(){
    const text=draft.trim()
    if(!text||submitting||reply.read().busy)return
    if(!workspace.isOffice()){
      reply.clearError()
      setSubmitting(true)
      try{if(await workspace.submit(text,false)==='sent')setDraft('')}
      finally{setSubmitting(false)}
      return
    }
    setDraft('')
    reply.send(text)
  }
  const zh=getLanguage()==='zh'
  return <div className="ai-composer">
    {error&&<p role="alert">{error}</p>}
    <AiComposer value={draft} busy={busy||submitting} onChange={setDraft} onSend={()=>void send()} onStop={reply.stop}
      ariaLabel={zh?'消息':'Message'} placeholder={zh?'继续此对话…':'Continue this conversation…'}
      hintIdle="" hintBusy="" sendLabel={zh?'发送':'Send'} stopLabel={zh?'停止':'Stop'} iconOnly/>
  </div>
}
