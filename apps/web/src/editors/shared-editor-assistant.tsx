import {addTokenUsage,type AgentTokenUsage,type AgentRunResult,bindDocumentHandoff,createAttachmentsSkill,withAttachedSkills,ATTACHMENT_IMAGE_EXTS,type AgentImage,type AttachedSkill} from '@genoffice/agent-core'
import {useEffect,useEffectEvent,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react'
import {AgentLoop,composeSkills} from '../../../../packages/agent-core/src/index'
import type {AiPanelPrefs,AiPanelSide} from '@genoffice/ui/ai-panel-prefs'
import {AI_QUEUE_LABELS,AiQueueStrip,AiUsageChip,AiTypingIndicator,useChatRunQueue,AiComposer,AiScopeQuote,type AiScopeQuoteData,AiPanelSideButton,AiSkillChips,AiSkillsMenu,Markdown,SentAttachments,useAiPanelResize,useAiPanelPrefs,useAssistantFileHistory,useAssistantThreadChange,useAssistantFocusRoot, useAssistantPendingWork,type MarkdownNav,type AiAttachmentLike} from '@genoffice/ui'
import {GensparkMark,IconNewChat} from '../../../docs/src/renderer/components/icons'
import {strings as pdfStrings} from '../../../pdf/src/renderer/i18n/strings'
import {ToolChipList,type ToolActivity} from '../../../pdf/src/renderer/ai/AiPanel'
import type {createEditorAssistant} from './assistant'
import '@genoffice/ui/ai-model-picker.css'
import '@genoffice/ui/ai-queue-strip.css'
import './shared-editor-assistant.css'
import './ai-dock-theme.css'

type Assistant=Awaited<ReturnType<typeof createEditorAssistant>>
type DraftFile=AiAttachmentLike&{image?:AgentImage}
type SelectionSnapshot={quote:AiScopeQuoteData|undefined;context:string}|null
type ComposerDraft={selection?:SelectionSnapshot;text:string;files:DraftFile[];skills:string[];version:number}
type RetryMessage={userId:number;draft:ComposerDraft;skillBodies:readonly AttachedSkill[]}
type AssistantPreset={text:string;nonce:number}
type ChatItem={id:number;failure?:(RetryMessage&{reason:string})|undefined;role:'user'|'assistant';text:string;sender?:'dsh';scope?:AiScopeQuoteData|undefined;files?:AiAttachmentLike[];previews?:Record<string,string>;skills?:string[];usage?:AgentTokenUsage;notice?:string;stopped?:boolean;tools?:ToolActivity[]}
type ImageAttachments=ReadonlyMap<string,{name:string;image:AgentImage}>
const toolImageAttachments=new WeakMap<AbortSignal,ImageAttachments>()
function imagePreview(image:AgentImage){
 return `data:${image.mime};base64,${image.base64}`
}
export function resolveTurnImageAttachment(reference:string,signal?:AbortSignal){
 return signal&&!signal.aborted?toolImageAttachments.get(signal)?.get(reference)?.image:undefined
}

export function SharedEditorAssistant({assistant,lang,context='',dock,emptyActions,selectionHint,getSelection,preset,onPresetHandled,widthKey,onMovePanel,onLocalEditDone,assistantNav,imageAttachmentReferences=false}:{assistant:Assistant;lang:'zh'|'en';context?:string;emptyActions?:ReactNode;selectionHint?:ReactNode;getSelection?:()=>SelectionSnapshot;dock?:{collapsed:boolean;setCollapsed(value:boolean):void};preset?:AssistantPreset|null;onPresetHandled?:(preset:AssistantPreset)=>void;widthKey?:string;onMovePanel?:(side:AiPanelSide)=>Promise<AiPanelPrefs>;onLocalEditDone?:()=>void;assistantNav?:MarkdownNav;imageAttachmentReferences?:boolean}){
 const [items,setItems]=useState<ChatItem[]>([]),[draft,setDraft]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
 const [phase,setPhase]=useState<'aiThinking'|'aiWorking'|'aiReplying'>('aiThinking')
 const [sessionUsage,setSessionUsage]=useState<AgentTokenUsage>()
 const [files,setFiles]=useState<DraftFile[]>([]),[attaching,setAttaching]=useState(false)
 const [dragOver,setDragOver]=useState(false)
 const [skills,setSkills]=useState<string[]>([]),[readingSkills,setReadingSkills]=useState(false)
 const pendingSkills=useRef<AbortController|undefined>(undefined),draftVersion=useRef(0)
 const chatVersion=useRef(0)
 const feedRef=useRef<HTMLDivElement>(null),followReply=useRef(true)
 const hasFileHistory=useAssistantFileHistory(assistant.workspace)
 const activeFiles=useRef<readonly DraftFile[]>([]),addingFiles=useRef(false)
 const activeImages=useRef<ImageAttachments|undefined>(undefined)
 const clearActiveAttachments=()=>{activeFiles.current=[];activeImages.current=undefined}
 const [localCollapsed,setLocalCollapsed]=useState(false)
 const collapsed=dock?.collapsed??localCollapsed
 const railEnabled=useAiPanelPrefs().showAiSidebar
 const {width,resizing,handle}=useAiPanelResize(widthKey,lang,!collapsed)
 const focusRoot=useAssistantFocusRoot<HTMLDivElement>()
 const inputRef=useRef<HTMLTextAreaElement>(null),railRef=useRef<HTMLButtonElement>(null)
 const focusAfterToggle=useRef(false)
 const changeCollapsed=(next:boolean)=>{focusAfterToggle.current=true;(dock?.setCollapsed??setLocalCollapsed)(next)}
 useEffect(()=>{if(!focusAfterToggle.current)return;focusAfterToggle.current=false;if(collapsed)railRef.current?.focus();else inputRef.current?.focus()},[collapsed])
 useLayoutEffect(()=>{
  const feed=feedRef.current
  if(feed&&!collapsed&&followReply.current)feed.scrollTop=feed.scrollHeight
 },[items,busy,error,collapsed,hasFileHistory])
 const seq=useRef(0),runToken=useRef<string|undefined>(undefined),continueRef=useRef<(instruction:string,token?:string)=>boolean>(()=>false)
 const recoverableDraft=useRef<(RetryMessage&{restoreComposer:boolean})|undefined>(undefined)
 const [restored,setRestored]=useState<ComposerDraft>()
 const capturedSelection=useRef<SelectionSnapshot|undefined>(undefined)
 const selectionReader=useRef(getSelection)
 selectionReader.current=getSelection
 const retry=restored?.version===draftVersion.current?restored:undefined
 const resuming=useRef<AbortController|undefined>(undefined)
 const checkRecovery=useRef<()=>void>(undefined)
 const editDone=useRef(onLocalEditDone),localEdit=useRef<'local'|'edited'|undefined>(undefined)
 const language=useRef(lang)
 language.current=lang
 editDone.current=onLocalEditDone
 const patchReply=(update:(reply:ChatItem)=>Partial<ChatItem>)=>setItems(current=>{
  const last=current.at(-1)
  return last?.role==='assistant'?[...current.slice(0,-1),{...last,...update(last)}]:current
 })
 const loop=useMemo(()=>{
  const attachmentSkill=createAttachmentsSkill({
   list:()=>activeFiles.current,
   async read(path,offset,count){
    const result=await assistant.api.readAttachment(path,offset,count)
    if(!result.ok||result.text===undefined||result.totalChars===undefined||result.offset===undefined)
     throw Error(result.error??'Attachment could not be read')
    return {text:result.text,totalChars:result.totalChars,offset:result.offset}
   },
  })
  const skill=composeSkills('shared-office-assistant','Use only the provided tools and context supplied by the user or this workspace. Follow the capabilities and limits of the offered skills. Only claim edits or saves confirmed by a successful tool result; never claim to inspect content you were not given.',[...assistant.extraSkills,{...attachmentSkill,get tools(){
    return activeFiles.current.some(file=>!file.image)?attachmentSkill.tools:[]
   },buildContext(){
    const images=activeImages.current
    const references=images?.size?'PDF image references for this message (reference | file name):\n'+
     [...images].map(([reference,{name}])=>reference+' | '+JSON.stringify(name)).join('\n'):''
    const selection=capturedSelection.current===undefined?selectionReader.current?.():capturedSelection.current
    return [selection?.context,attachmentSkill.buildContext?.(),references].filter(Boolean).join('\n\n')
   }}])
  const executeTool=skill.executeTool
  skill.executeTool=async(call,signal)=>{
   const images=activeImages.current
   if(!signal||!images?.size||(call.name!=='insert_image'&&call.name!=='replace_image'))return executeTool(call,signal)
   toolImageAttachments.set(signal,images)
   try{return await executeTool(call,signal)}finally{toolImageAttachments.delete(signal)}
  }
  function completionNotice(result:AgentRunResult){
   const lang=language.current
   if(result.cancelled)return ''
   const lengthNotice=result.truncated?(lang==='zh'?'回复达到模型长度上限。请将剩余内容分段继续。':'The reply reached the model’s length limit. Continue with smaller requests.'):''
   return [result.turnLimit&&pdfStrings[lang].aiTurnLimit,lengthNotice].filter(Boolean).join(' ')
  }
  return new AgentLoop({
   fileChatNotice:completionNotice,
   transport:assistant.transport,
   skill,
   allowDelegationYield:true,
   allowHarnessResume:!!assistant.continuationRevision,
   // Browser-local attachment handles cannot be recovered after a refresh.
   canCheckpointHarness:()=>!activeFiles.current.length,
   events:{
    onUsage:usage=>{
     setSessionUsage(previous=>addTokenUsage(previous,usage))
     patchReply(last=>({usage:addTokenUsage(last.usage,usage)}))
    },
    onTurnEnd:()=>{
     setPhase('aiThinking')
     const id=seq.current++
     setItems(current=>{
      const last=current.at(-1)
      if(last?.role!=='assistant'||!last.text)return current
      const {usage,...completed}=last
      return [...current.slice(0,-1),completed,{id,role:'assistant',text:'',...(usage&&{usage})}]
     })
    },
    onText:text=>{if(text){setPhase('aiReplying');recoverableDraft.current=undefined;patchReply(()=>({text}))}},
    onToolStart:call=>{
     setPhase('aiWorking')
     recoverableDraft.current=undefined
     patchReply(last=>({tools:[...(last.tools??[]),{name:call.name,summary:call.name.replace(/[_-]+/g,' '),running:true}]}))
    },
    onToolExecuted:({call,execution})=>{
     if(localEdit.current==='local'&&execution.mutated&&!execution.isError)localEdit.current='edited'
     patchReply(last=>{
      const tools=[...(last.tools??[])]
      if(tools.at(-1)?.running)tools.pop()
      tools.push({name:call.name,summary:execution.summary,isError:execution.isError,output:execution.output?.slice(0,2000)})
      return {tools}
     })
    },
    onDone:result=>{
     recoverableDraft.current=undefined
     clearActiveAttachments()
     const edited=localEdit.current==='edited'
     localEdit.current=undefined
     const token=runToken.current
     runToken.current=undefined
     const notice=completionNotice(result)
     if(token)assistant.control?.endRun?.(token,{text:[result.text,notice].filter(Boolean).join('\n\n'),cancelled:result.cancelled,failed:result.turnLimit||result.truncated,yielded:result.yielded})
     else if(result.yielded)assistant.control?.reportYield(result.yielded.taskIds)
     const noticeId=seq.current++
     setItems(current=>{
      const last=current.at(-1)
      // Resumed turns render from shared history; their limit notice still belongs in the feed.
      if(last?.role!=='assistant')return notice?[...current,{id:noticeId,role:'assistant',text:'',notice}]:current
      let text=result.text||last.text
      if(!text.trim()&&!notice&&!result.cancelled&&!result.yielded&&!last.tools?.length)text=pdfStrings[language.current].aiNoReply
      return [...current.slice(0,-1),{...last,notice,stopped:result.cancelled,text,
       tools:last.tools?.filter(tool=>!tool.running),
      }]
     })
     setBusy(false)
     if(edited&&!result.cancelled&&!result.turnLimit&&!result.truncated&&!result.yielded)editDone.current?.()
    },
    onError:message=>{
     const unsent=recoverableDraft.current
     recoverableDraft.current=undefined
     localEdit.current=undefined
     if(unsent){
      setItems(current=>current.map(item=>item.id===unsent.userId?{...item,failure:{...unsent,reason:message}}:item))
      const original=unsent.draft
      if(unsent.restoreComposer&&original.version===draftVersion.current){
       setRestored(original);setDraft(original.text);setFiles(original.files);setSkills(original.skills)
      }
     }
     clearActiveAttachments()
     const token=runToken.current;runToken.current=undefined
     if(token)assistant.control?.endRun?.(token,{text:message,cancelled:false,failed:true})
     const noticeId=seq.current++
     setItems(current=>{
      const last=current.at(-1)
      if(last?.role!=='assistant')return [...current,{id:noticeId,role:'assistant',text:'',notice:message}]
      return [...current.slice(0,-1),{...last,...(!unsent&&{notice:message}),tools:last.tools?.filter(tool=>!tool.running)}]
     })
     setBusy(false)
    },
   },
  })
 },[assistant])
 useEffect(()=>bindDocumentHandoff(assistant.transport,async(instruction,handoff)=>{
  const result=runOffice(instruction,undefined,handoff);return typeof result==='boolean'?undefined:result
 }))
 useEffect(()=>()=>{pendingSkills.current?.abort();loop.cancel()},[loop])
 useEffect(()=>{
  const {coding,fileChat,continuationRevision}=assistant
  if(!coding||!fileChat||!continuationRevision)return
  let mounted=true
  const attempted=new Set<string>()
  const check=()=>{
   if(!mounted||resuming.current||pendingSkills.current||loop.busy||loop.messages.length||seq.current||chatVersion.current||!continuationRevision())return
   const task=coding.snapshot().find(item=>{
    if(!item.continuationModelId||attempted.has(item.id))return false
    if(assistant.catalog.entries.some(entry=>entry.id===item.continuationModelId))return true
    attempted.add(item.id)
    setError(lang==='zh'?'原模型已不可用。请在任务卡片查看结果。':'The original model is unavailable. See the task card for its result.')
    return false
   })
   if(!task)return
   attempted.add(task.id)
   const observer=new AbortController()
   resuming.current=observer;setPhase('aiThinking');setBusy(true);setError('')
   void (async()=>{
    let started=false
    try{
     const run=await coding.resume(task.id,observer.signal)
     if(!run?.checkpoint.chatTurnId||observer.signal.aborted)return
     const chat=await fileChat.resume(run.checkpoint.chatTurnId,loop)
     if(!mounted||observer.signal.aborted)return
     if(!chat||continuationRevision()!==run.revision)throw Error('Office conversation unavailable')
     localEdit.current='local'
     started=loop.resumeHarness(run.checkpoint,run.result,{chat,modelId:run.modelId,canContinue:()=>continuationRevision()===run.revision})
     if(!started)throw Error('Office conversation unavailable')
    }catch{
     if(mounted&&!observer.signal.aborted)setError(lang==='zh'?'无法继续原对话。请在任务卡片查看结果。':'Could not continue the original conversation. See the task card for its result.')
    }finally{
     if(resuming.current===observer){
      resuming.current=undefined
      if(mounted&&!started){
       localEdit.current=undefined;setBusy(false)
       if(!observer.signal.aborted)check()
      }
     }
    }
   })()
  }
  const unsubscribe=coding.subscribe(check)
  checkRecovery.current=check
  return ()=>{mounted=false;checkRecovery.current=undefined;resuming.current?.abort();unsubscribe()}
 },[assistant,loop,lang])
 // The host can become ready after the final task event. Recheck after its layout effects update the lifecycle.
 useEffect(()=>{checkRecovery.current?.()})
 function runOffice(instruction:string,continuationToken?:string,handoff?:import('@genoffice/agent-core').DocumentHandoffOptions,composerDraft?:ComposerDraft,skillBodies:readonly AttachedSkill[]=[],restoreComposer=true){
  if(busy||loop.busy||resuming.current||pendingSkills.current)return false
  const token=assistant.control?.beginRun?.(instruction,continuationToken)
  if(assistant.control?.beginRun&&!token)return false
  followReply.current=true
  const attachments=composerDraft?.files??[]
  activeFiles.current=attachments
  if(restoreComposer)setRestored(undefined)
  const selection=composerDraft?.selection!==undefined?composerDraft.selection:getSelection?.()??null
  const userId=seq.current++,replyId=seq.current++
  recoverableDraft.current=composerDraft&&{userId,draft:{...composerDraft,selection},skillBodies,restoreComposer}
  localEdit.current=handoff?undefined:'local'
  const previews=Object.fromEntries(attachments.flatMap(file=>file.image?[[file.path,imagePreview(file.image)]]:[]))
  const scope=handoff||continuationToken?undefined:selection?.quote
  runToken.current=token;setPhase('aiThinking');setError('');setItems(current=>[...current,{id:userId,role:'user',text:instruction,scope,previews,files:attachments.map(({path,name,ext,sizeBytes})=>({path,name,ext,sizeBytes})),skills:composerDraft?.skills,...(handoff&&{sender:'dsh' as const})},{id:replyId,role:'assistant',text:''}]);setBusy(true)
  try{
   if(handoff)return loop.runDocumentHandoff(instruction,handoff)
   if(imageAttachmentReferences){
    const images=new Map<string,{name:string;image:AgentImage}>()
    for(const {image,name} of attachments)if(image)images.set('attachment://'+crypto.randomUUID(),{name,image})
    activeImages.current=images
   }
   const prompt=context?`${instruction}\n\nOpen file context:\n${context}`:instruction
   capturedSelection.current=selection
   loop.run(withAttachedSkills(prompt,skillBodies),attachments.flatMap(file=>file.image?[file.image]:[]),skillBodies.length?instruction:undefined,continuationToken?undefined:{text:instruction,attachments,...(scope?.text&&{scope:{label:scope.label,text:scope.text}})})
   return true
  }catch(error){if(token)assistant.control?.endRun?.(token,{text:String(error),cancelled:false,failed:true});runToken.current=undefined;clearActiveAttachments();setBusy(false);return false}finally{capturedSelection.current=undefined}
 }
 useLayoutEffect(()=>{
  continueRef.current=(instruction,token)=>runOffice(instruction,token)===true
 })
 useEffect(()=>{
  const control=assistant.control
  if(!control)return
  return control.register({
   isBusy:()=>loop.busy||!!pendingSkills.current,
   cancelRun:token=>{if(runToken.current===token)loop.cancel()},
   requestYield:taskIds=>loop.requestYield(taskIds),
   continue:(instruction,token)=>continueRef.current(instruction,token),
   execute:(instruction,signal)=>loop.runScoped(instruction,{signal,allowedTools:control.allowedTools}),
  })
 },[assistant,loop])
 function canAttach(){
  return !addingFiles.current&&!pendingSkills.current&&!resuming.current&&(!(busy||loop.busy)||assistant.workspace.isOffice())
 }
 async function attach(load:()=>ReturnType<Assistant['api']['pickAttachments']>){
  if(!canAttach())return
  const version=chatVersion.current
  addingFiles.current=true;setAttaching(true);setError('')
  try{
   const {accepted,rejected}=await load(),next:DraftFile[]=[]
   if(version!==chatVersion.current)return
   let imageChars=files.reduce((sum,file)=>sum+(file.image?.base64.length??0),0)
   for(const file of accepted){
    if(files.some(item=>item.path===file.path)||next.some(item=>item.path===file.path))continue
    if(files.length+next.length>=20){
     rejected.push(lang==='zh'?'每条消息最多添加 20 个附件。':'A message can have up to 20 attachments.')
     break
    }
    if(ATTACHMENT_IMAGE_EXTS.has(file.ext)){
     const result=await assistant.api.readAttachmentImage(file.path)
     if(version!==chatVersion.current)return
     if(!result.ok||!result.base64||!result.mime){rejected.push(result.error??file.name);continue}
     // Leave room for the prompt, document context, and tool results in the request.
     if(imageChars+result.base64.length>8*1024*1024){
      rejected.push(lang==='zh'?'附件图片总量过大。请压缩或分条发送。':'Attached images are too large together. Compress them or send them separately.')
      continue
     }
     imageChars+=result.base64.length
     next.push({...file,image:{base64:result.base64,mime:result.mime}})
    }else next.push(file)
   }
   if(next.length){draftVersion.current++;setFiles(current=>[...current,...next])}
   if(rejected.length)setError(rejected.join(' · '))
  }catch(error){if(version===chatVersion.current)setError(error instanceof Error?error.message:String(error))}
  finally{if(version===chatVersion.current){addingFiles.current=false;setAttaching(false)}}
 }
 function toggleSkill(name:string){
  if(pendingSkills.current)return
  draftVersion.current++
  setSkills(current=>current.includes(name)?current.filter(item=>item!==name):[...current,name])
 }
 const queue=useChatRunQueue<{draft:ComposerDraft;bodies:AttachedSkill[]}>({
  busy:busy||readingSkills||attaching,
  submit:(text,entry)=>assistant.workspace.isOffice()&&runOffice(text,undefined,undefined,{...entry.draft,text},entry.bodies)===true,
 })
 function retryMessage(failure:RetryMessage){
  const original=failure.draft
  if(runOffice(original.text.trim(),undefined,undefined,original,failure.skillBodies,retry===original)!==true)return
  if(retry===original){setDraft('');setFiles([]);setSkills([])}
  setItems(current=>current.map(item=>item.id===failure.userId?{...item,failure:undefined}:item))
 }
 async function send(enqueue=false){
  const text=draft.trim()
  if(!text||(!enqueue&&(busy||loop.busy))||resuming.current||addingFiles.current||pendingSkills.current)return
  setError('')
  if(!assistant.workspace.isOffice()){
   if(enqueue)return
   const hasExtras=files.length>0||skills.length>0
   if(hasExtras){await assistant.workspace.submit(text,true);return}
   followReply.current=true
   const id=seq.current++, version=draftVersion.current
   setDraft('')
   setItems(current=>[...current,{id,role:'user',text}])
   if(await assistant.workspace.submit(text,false)==='failed'){
    setItems(current=>current.filter(item=>item.id!==id))
    if(draftVersion.current===version)setDraft(draft)
   }
   return
  }
  const failed=retry&&items.find(item=>item.failure?.draft===retry)?.failure
  if(!enqueue&&failed){retryMessage(failed);return}
  const original={text:draft,files,skills,version:draftVersion.current,selection:retry?retry.selection??null:getSelection?.()??null}
  let bodies:AttachedSkill[]=[]
  if(skills.length){
   const preparation=new AbortController()
   pendingSkills.current=preparation;setReadingSkills(true)
   try{
    bodies=await Promise.all(skills.map(async name=>({name,body:await assistant.api.skillText(name)})))
   }catch{
    if(!preparation.signal.aborted)setError(lang==='zh'?'无法读取所选技能。请重试，或移除不可用的技能。':'Could not read the selected skills. Try again or remove unavailable skills.')
    return
   }finally{
    if(pendingSkills.current===preparation){pendingSkills.current=undefined;setReadingSkills(false)}
   }
   if(preparation.signal.aborted||draftVersion.current!==original.version)return
  }
  setDraft('');setFiles([]);setSkills([])
  if(enqueue){
   queue.enqueue(text,{draft:{...original,version:++draftVersion.current},bodies})
   return
  }
  if(!runOffice(text,undefined,undefined,original,bodies)){
   recoverableDraft.current=undefined
   setDraft(draft);setFiles(files);setSkills(skills)
  }
 }
 const handledPreset=useRef<AssistantPreset|null>(null)
 const sendPreset=useEffectEvent((request:AssistantPreset)=>{
  if(handledPreset.current===request)return
  handledPreset.current=request
  onPresetHandled?.(request)
  const retryDraft=draft||files.length||skills.length?undefined:{text:request.text,files:[],skills:[],version:draftVersion.current}
  if(assistant.workspace.isOffice()&&!addingFiles.current&&runOffice(request.text,undefined,undefined,retryDraft))return
  draftVersion.current++
  setDraft(current=>current.trim()&&current!==request.text?`${current}\n\n${request.text}`:request.text)
 })
 useEffect(()=>{if(preset)sendPreset(preset)},[preset])
 function stop(){
  queue.hold()
  if(pendingSkills.current){
   pendingSkills.current.abort();pendingSkills.current=undefined;setReadingSkills(false)
  }
  resuming.current?.abort();loop.cancel()
 }
 function newChat(local:boolean){
  followReply.current=true
  queue.clear()
  chatVersion.current++;draftVersion.current++
  pendingSkills.current?.abort();pendingSkills.current=undefined;setReadingSkills(false)
  resuming.current?.abort();resuming.current=undefined
  if(local)assistant.workspace.fileHistory?.reset()
  loop.reset();assistant.control?.resetConversation?.()
  runToken.current=undefined;recoverableDraft.current=undefined;localEdit.current=undefined
  clearActiveAttachments();addingFiles.current=false;setAttaching(false);setFiles([]);setSkills([])
  setRestored(undefined);setItems([]);setBusy(false);setError('')
  if(local)inputRef.current?.focus()
 }
 useAssistantPendingWork(busy || readingSkills || attaching || !!draft || !!files.length || !!skills.length || !!queue.queued.length)
 useAssistantThreadChange(assistant.workspace,()=>newChat(false))
 const newChatLabel=lang==='zh'?'新对话':'New chat'
 const conversation=assistant.workspace.conversation
 const messages:ReactNode=<>
  {items.map((item,index)=><div data-sender={item.sender} className={`ai-msg ai-msg-${item.role}`} key={item.id}>
   {!!item.tools?.length&&<ToolChipList tools={item.tools} requestRunning={busy&&index===items.length-1}/>}
   {item.usage&&<div className="ai-message-usage"><AiUsageChip usage={item.usage} lang={lang}/></div>}
   {item.text&&<>
    {item.scope&&<AiScopeQuote scope={item.scope}/>}
    {!!item.files?.length&&<SentAttachments atts={item.files} previews={item.previews??{}}/>}
    {item.role==='user'?<span dir="auto" style={{whiteSpace:'pre-wrap'}}>{item.text}</span>:<Markdown text={item.text} nav={assistantNav}/>}
    <AiSkillChips lang={lang} names={item.skills??[]}/>
   </>}
   {item.failure&&<div className="ai-msg-undelivered">
    {pdfStrings[lang].aiUndelivered} <span role="alert">{item.failure.reason}</span>
    {assistant.workspace.isOffice()&&!busy&&<button type="button" className="ai-retry-btn" disabled={readingSkills||attaching} onClick={()=>item.failure&&retryMessage(item.failure)}>{pdfStrings[lang].aiRetry}</button>}
   </div>}
   {item.stopped&&<small className="assistant-reply-status">{pdfStrings[lang].aiStopped}</small>}
   {item.notice&&<p role="alert">{item.notice}</p>}
  </div>)}
  {busy&&<AiTypingIndicator label={pdfStrings[lang][phase]}/>}
  {error&&<p role="alert">{error}</p>}
 </>
 return <div ref={focusRoot} className={`ai-dock shared-assistant-dock${collapsed?' collapsed':''}${collapsed&&!railEnabled?' ai-dock-off':''}${resizing?' ai-panel-resizing':''}`} style={widthKey?{'--ai-panel-width':`${width}px`} as CSSProperties:undefined}>
  <button ref={railRef} type="button" className="ai-rail" hidden={!collapsed||!railEnabled} aria-label={lang==='zh'?'展开 AI 助手':'Expand AI assistant'} onClick={()=>changeCollapsed(false)}><GensparkMark size={22}/></button>
  <section hidden={collapsed} className={`shared-editor-assistant ai-panel${dragOver?' ai-panel-dragover':''}`} aria-label={lang==='zh'?'Office 助手':'Office assistant'}
   onDragOver={event=>{
    if(!event.dataTransfer.types.includes('Files'))return
    event.preventDefault();event.stopPropagation()
    const available=canAttach()
    event.dataTransfer.dropEffect=available?'copy':'none'
    setDragOver(available)
   }}
   onDragLeave={event=>{
    if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setDragOver(false)
   }}
   onDrop={event=>{
    setDragOver(false)
    const dropped=Array.from(event.dataTransfer.files)
    if(!dropped.length)return
    event.preventDefault();event.stopPropagation()
    void attach(()=>assistant.api.addAttachmentFiles(dropped))
   }}>
  <header className="shared-editor-assistant-head ai-panel-header"><span className="ai-panel-title"><GensparkMark size={22}/>{lang==='zh'?'AI 助手':'AI Assistant'}</span><div className="ai-panel-header-actions">
   {onMovePanel&&<AiPanelSideButton lang={lang} onMove={onMovePanel}/>}
   {(items.length>0||hasFileHistory)&&<button type="button" className="ai-header-btn" onClick={()=>newChat(true)} data-tip={newChatLabel} aria-label={newChatLabel}><IconNewChat size={16}/></button>}
   <button type="button" className="ai-header-btn ai-panel-collapse" aria-label={lang==='zh'?'收起 AI 助手':'Collapse AI assistant'} onClick={()=>changeCollapsed(true)}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M7 3v14m6-10-3 3 3 3"/></svg></button></div></header>
  {assistant.workspace.panel}
  <div ref={feedRef} className="shared-assistant-feed ai-chat" onScroll={event=>{
   const feed=event.currentTarget
   if(feed.clientHeight>0)followReply.current=feed.scrollHeight-feed.scrollTop-feed.clientHeight<48
  }}>{!items.length&&!hasFileHistory&&<div className="ai-chat-empty"><div className="ai-chat-empty-title">{lang==='zh'?'可以帮你做什么？':'How can I help?'}</div><div className="ai-chat-empty-body">{lang==='zh'?'总结内容、核对信息，或描述需要完成的修改。':'Summarize content, check details, or describe a change.'}</div>{assistant.workspace.isOffice()&&emptyActions}</div>}{conversation?conversation(messages,assistantNav?[assistantNav]:[]):messages}</div>
  <div className="shared-editor-assistant-composer ai-composer">
   <AiComposer queueStrip={<AiQueueStrip items={queue.queued} labels={AI_QUEUE_LABELS[lang]} paused={queue.paused}
    onTogglePause={queue.togglePaused} onUpdate={queue.update} onRemove={queue.remove} onClear={queue.clear} onMove={queue.move}/>}
    onQueue={busy&&!readingSkills&&!resuming.current&&assistant.workspace.isOffice()?()=>void send(true):undefined}
    queuePlaceholder={AI_QUEUE_LABELS[lang].queuePlaceholder} value={draft} busy={busy||readingSkills} sendDisabled={attaching} textareaRef={inputRef} ariaLabel={lang==='zh'?'消息':'Message'} placeholder={lang==='zh'?'描述你想完成的事…':'Describe what you want done…'} hintIdle="" hintBusy="" sendLabel={lang==='zh'?'发送':'Send'} stopLabel={lang==='zh'?'停止':'Stop'} iconOnly header={<>
   <AiSkillChips lang={lang} names={skills} onRemove={toggleSkill}/>
   {retry?(retry.selection?.quote&&<AiScopeQuote scope={retry.selection.quote}/>):selectionHint}
   {readingSkills&&<span role="status">{lang==='zh'?'正在读取技能…':'Reading skills…'}</span>}
   {(files.length>0||attaching)&&<div className="shared-assistant-file-list">
    {files.map(file=><span key={file.path}>{file.image&&<img src={imagePreview(file.image)} alt=""/>}<span>{file.name}</span><button type="button" disabled={attaching} aria-label={(lang==='zh'?'移除附件 ':'Remove attachment ')+file.name} onClick={()=>{draftVersion.current++;setFiles(current=>current.filter(item=>item.path!==file.path))}}>×</button></span>)}
    {attaching&&<span role="status">{lang==='zh'?'正在读取附件…':'Reading attachments…'}</span>}
   </div>}
   </>}
   footerStart={<>{assistant.modelPicker}{sessionUsage&&<AiUsageChip usage={sessionUsage} session lang={lang}/>}<AiSkillsMenu lang={lang} listSkills={assistant.api.skillsList} selected={skills} onToggle={toggleSkill} onAddFile={()=>void attach(assistant.api.pickAttachments)} onManage={()=>void assistant.api.openSkillsSettings()}/></>}
   onPasteFiles={incoming=>void attach(()=>assistant.api.addAttachmentFiles(incoming,'clipboard'))} onChange={value=>{draftVersion.current++;setDraft(value)}} onSend={()=>void send()} onStop={stop}/>
  </div>
  {widthKey&&!collapsed&&<div {...handle}/>}
 </section></div>
}
