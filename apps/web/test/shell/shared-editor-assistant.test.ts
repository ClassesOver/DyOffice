import {act,createElement as h} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,expect,test,vi} from 'vitest'
import {bindFileChat} from '@genoffice/agent-core'
import {DEFAULT_MAX_TURNS} from '../../../../packages/agent-core/src/loop'
import {createCodingSkill} from '../../../../packages/agent-core/src/coding-skill'
import {createAssistantWorkspace} from '../../../../packages/browser-host/src/assistant-workspace'
import {SharedEditorAssistant} from '../../src/editors/shared-editor-assistant'

const roots:ReturnType<typeof createRoot>[]=[]
afterEach(async()=>{await act(async()=>roots.splice(0).forEach(root=>root.unmount()));document.body.replaceChildren()})

function fixture(delegate=false){
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);roots.push(root)
 const run=vi.fn(async()=>({agent:{id:'codex',name:'Codex',origin:'builtin' as const},summary:'done',output:'checked'}))
 const workspace=createAssistantWorkspace({agents:[{id:'codex',name:'Codex',origin:'builtin',capabilities:['coding']}],coding:{run,snapshot:()=>[],subscribe:()=>()=>{},cancel:vi.fn()}})
 const stream=vi.fn((_input,callbacks)=>{
  if(delegate&&stream.mock.calls.length===1)callbacks.onToolCall({id:'call-1',name:'delegate_agent_task',input:{instruction:'检查代码'}})
  else callbacks.onDelta(delegate?'检查完成':'流式回答')
  callbacks.onDone();return {cancel(){}}
 })
 const assistant={available:true,transport:{beginRun:()=>false,stream},extraSkills:delegate?[createCodingSkill({run})]:[],selected:()=> 'model-a',workspace:{...workspace, panel:h('div'),isOffice:workspace.isOffice,submit:workspace.submit},api:{skillsList:async()=>[]},modelPicker:h('button',null,'模型选择')} as never
 return {host,root,assistant,run,stream,workspace}
}

test('Office messages stream through the shared assistant transport',async()=>{
 const f=fixture();await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'总结文档');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 expect(f.stream).toHaveBeenCalledOnce();expect(f.host.textContent).toContain('流式回答')
 expect(f.host.querySelector('.ai-usage-chip')).toBeNull()
})

test('Stop during PDF conversation summarization leaves the original history available for the next question',async()=>{
 const f=fixture(),stop=vi.fn(),cancel=vi.fn()
 const history=[
  {role:'user' as const,text:'Original question'},
  {role:'assistant' as const,text:'Long reply. '.repeat(25000)},
  {role:'user' as const,text:'Recent question'},
  {role:'assistant' as const,text:'Recent answer'},
 ]
 const unbind=bindFileChat((f.assistant as {transport:Parameters<typeof bindFileChat>[0]}).transport,()=>({
  history:async()=>history.splice(0),stop,text(){},finish(){},
 }))
 f.stream.mockImplementation(()=>({cancel}))
 try{
  await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en'})))
  const input=f.host.querySelector('textarea')!
  async function send(text:string){
   await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,text)
    input.dispatchEvent(new Event('input',{bubbles:true}))
   })
   await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click())
  }
  await send('First follow-up')
  expect(f.stream).toHaveBeenCalledTimes(1)
  const [summary,callbacks]=f.stream.mock.calls[0]!
  expect(summary.tools).toEqual([])
  await act(async()=>callbacks.onDelta('Partial summary'))
  await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!.click())
  expect(cancel).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
  await send('Next follow-up')
  expect(f.stream).toHaveBeenCalledTimes(2)
  expect(f.stream.mock.calls[1]![0].messages).toEqual(summary.messages)
  await act(async()=>callbacks.onDone())
  expect(f.stream).toHaveBeenCalledTimes(2)
 }finally{unbind()}
})

test('PDF assistant announces model and tool phases throughout the turn',async()=>{
 const f=fixture(),gate=Promise.withResolvers<{summary:string;output:string}>()
 const assistant={...(f.assistant as object),extraSkills:[{
  id:'pdf',systemPrompt:'Read the PDF',tools:[{name:'read_pdf',description:'Read',inputSchema:{type:'object'}}],
  executeTool:()=>gate.promise,
 }]} as never
 f.stream.mockImplementation(()=>({cancel(){}}))
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en',preset:{text:'Read this PDF',nonce:1}})))
 const status=()=>f.host.querySelector('.ai-typing')?.getAttribute('aria-label')
 expect(status()).toBe('Thinking')
 const first=f.stream.mock.calls[0]![1]
 await act(async()=>{first.onDelta('Checking the PDF');first.onToolCall({id:'read',name:'read_pdf',input:{}});first.onDone()})
 expect(status()).toBe('Working')
 await act(async()=>gate.resolve({summary:'Read PDF',output:'Page one'}))
 expect(status()).toBe('Thinking')
 const second=f.stream.mock.calls[1]![1]
 await act(async()=>second.onDelta('Partial reply'))
 expect(status()).toBe('Replying')
 await act(async()=>second.onDone())
 expect(status()).toBeUndefined()
 expect(Array.from(f.host.querySelectorAll('.ai-msg-assistant .ai-md'),node=>node.textContent)).toEqual(['Checking the PDF','Partial reply'])
})

test('PDF assistant totals reported usage per reply and across new chats',async()=>{
 const f=fixture(true)
 f.stream.mockImplementation((_input,callbacks)=>{
  const turn=f.stream.mock.calls.length
  if(turn===1)callbacks.onToolCall({id:'call',name:'delegate_agent_task',input:{instruction:'Read'}})
  else callbacks.onDelta('Finished')
  callbacks.onUsage({inputTokens:turn*10,outputTokens:turn})
  callbacks.onDone()
  return {cancel(){}}
 })
 const render=(nonce:number)=>act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en',preset:{text:'Read',nonce}})))
 await render(1)
 const reply=()=>f.host.querySelector('.ai-message-usage')?.textContent
 const total=()=>f.host.querySelector('.ai-composer .ai-usage-chip')?.textContent
 expect(reply()).toBe('↑30 ↓3')
 expect(total()).toBe('Σ ↑30 ↓3')
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click())
 expect(reply()).toBeUndefined()
 await render(2)
 expect(reply()).toBe('↑30 ↓3')
 expect(total()).toBe('Σ ↑60 ↓6')
})

test('PDF assistant shows the attached picture before and after sending the message',async()=>{
 const f=fixture()
 const file=new File(['image'],'diagram.png',{type:'image/png'})
 const meta={name:file.name,path:'web-attachment:diagram',ext:'png',sizeBytes:file.size}
 const assistant={...(f.assistant as object),api:{skillsList:async()=>[],
  addAttachmentFiles:async()=>({accepted:[meta],rejected:[]}),
  readAttachmentImage:async()=>({ok:true,mime:'image/png',base64:'aW1hZ2U='}),
 }} as never
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en'})))
 const input=f.host.querySelector('textarea')!
 const paste=new Event('paste',{bubbles:true,cancelable:true})
 Object.defineProperty(paste,'clipboardData',{value:{files:[file]}})
 await act(async()=>{input.dispatchEvent(paste)})
 const preview='data:image/png;base64,aW1hZ2U='
 expect(f.host.querySelector('.shared-assistant-file-list img')?.getAttribute('src')).toBe(preview)
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Describe this diagram');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click())
 expect(f.host.querySelector('.ai-msg-user img[alt="diagram.png"]')?.getAttribute('src')).toBe(preview)
 expect(f.host.querySelector('.shared-assistant-file-list')).toBeNull()
})

test('PDF assistant accepts a multi-file drop and leaves plain text drops to the input',async()=>{
 const f=fixture()
 const files=['first.txt','second.txt'].map(name=>new File([name],name))
 const addAttachmentFiles=vi.fn(async(incoming:File[])=>({
  accepted:incoming.map(file=>({path:file.name,name:file.name,ext:'txt',sizeBytes:file.size})),rejected:[],
 }))
 const assistant={...(f.assistant as object),api:{skillsList:async()=>[],addAttachmentFiles}} as never
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en'})))
 const input=f.host.querySelector('textarea')!
 const drop=(types:string[],files:File[])=>{
  const event=new Event('drop',{bubbles:true,cancelable:true})
  Object.defineProperty(event,'dataTransfer',{value:{types,files}})
  return input.dispatchEvent(event)
 }
 expect(drop(['text/plain'],[])).toBe(true)
 expect(addAttachmentFiles).not.toHaveBeenCalled()
 await act(async()=>{expect(drop(['Files'],files)).toBe(false)})
 expect(addAttachmentFiles).toHaveBeenCalledWith(files)
 expect(Array.from(f.host.querySelectorAll('.shared-assistant-file-list button'),button=>button.getAttribute('aria-label')))
  .toEqual(['Remove attachment first.txt','Remove attachment second.txt'])
})

test.each([true,false])('PDF composer waits for the attachment result before sending (accepted: %s)',async accepted=>{
 const f=fixture()
 const file=new File(['notes'],'notes.txt')
 const result={accepted:accepted?[{name:file.name,path:'web-attachment:notes',ext:'txt',sizeBytes:file.size}]:[],rejected:accepted?[]:['Could not read notes.txt']}
 let finish!:()=>void
 const assistant={...(f.assistant as object),api:{skillsList:async()=>[],
  addAttachmentFiles:()=>new Promise(resolve=>{finish=()=>resolve(result)}),
 }} as never
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en'})))
 const input=f.host.querySelector('textarea')!
 const paste=new Event('paste',{bubbles:true,cancelable:true})
 Object.defineProperty(paste,'clipboardData',{value:{files:[file]}})
 await act(async()=>{input.dispatchEvent(paste)})
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Read my notes');input.dispatchEvent(new Event('input',{bubbles:true}))})
 const send=f.host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!
 expect(send.disabled).toBe(true)
 await act(async()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));send.click()})
 expect(f.stream).not.toHaveBeenCalled()
 await act(async()=>finish())
 expect(send.disabled).toBe(false)
 expect(input.value).toBe('Read my notes')
 if(!accepted)expect(f.host.querySelector('[role="alert"]')?.textContent).toContain('Could not read notes.txt')
 await act(async()=>send.click())
 expect(f.stream).toHaveBeenCalledOnce()
})

test.each(['finish','stop','reset'])('PDF handles a queued follow-up when the current run ends with %s',async action=>{
 const f=fixture()
 const file=new File(['queued'],'queued.txt')
 const assistant={...(f.assistant as object),api:{skillsList:async()=>[],addAttachmentFiles:async()=>({
  accepted:[{path:'queued-file',name:file.name,ext:'txt',sizeBytes:file.size}],rejected:[],
 })}} as never
 let selected='Selected at send'
 let finish!:()=>void
 f.stream.mockImplementation((_input,callbacks)=>{
  finish=()=>{callbacks.onDelta('Done');callbacks.onDone()}
  return {cancel(){callbacks.onDone()}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en',getSelection:()=>({quote:{label:'Page 1',text:selected},context:selected})})))
 const input=f.host.querySelector('textarea')!
 const type=(text:string)=>act(async()=>{
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,text)
  input.dispatchEvent(new Event('input',{bubbles:true}))
 })
 const enter=()=>act(async()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
 await type('First question');await enter()
 const transfer={types:['Files'],files:[file],dropEffect:'none'}
 for(const type of ['dragover','drop']){
  const event=new Event(type,{bubbles:true,cancelable:true})
  Object.defineProperty(event,'dataTransfer',{value:transfer})
  await act(async()=>{input.dispatchEvent(event)})
  expect(transfer.dropEffect).toBe('copy')
 }
 expect(f.host.querySelector('.shared-assistant-file-list')?.textContent).toContain(file.name)
 await type('Follow up');await enter()
 expect(f.host.querySelector('.shared-assistant-file-list')).toBeNull()
 expect(f.stream).toHaveBeenCalledTimes(1)
 expect(input.value).toBe('')
 expect(f.host.querySelector('.ai-queue-toggle')?.textContent).toContain('1')
 selected='Selected later'
 await type('Unsent draft')
 if(action==='reset')await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click())
 else if(action==='stop'){
  await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!.click())
  expect(f.stream).toHaveBeenCalledTimes(1)
  await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Resume the queue"]')!.click())
 }else await act(async()=>finish())
 expect(f.host.querySelector('.ai-queue-toggle')).toBeNull()
 expect(f.stream).toHaveBeenCalledTimes(action==='reset'?1:2)
 if(action!=='reset'){
  expect(f.stream.mock.calls[1]![0].messages.at(-1).text).toContain(file.name)
  expect(f.stream.mock.calls[1]![0].messages.at(-1).text).toContain('Follow up')
  expect(f.stream.mock.calls[1]![0].messages.at(-1).text).toContain('Selected at send')
  expect(f.stream.mock.calls[1]![0].messages.at(-1).text).not.toContain('Selected later')
  await act(async()=>finish())
 }
 expect(input.value).toBe('Unsent draft')
})

test('shared chat shows the final reply without an execution card and preserves tool results',async()=>{
 const f=fixture(),onLocalEditDone=vi.fn()
 const output=JSON.stringify({items:[
  {ok:true,result:{artifact:{resultId:'result-1'},totalRows:1,preview:[{amount:42,note:'x'.repeat(20000)}]}},
  {ok:false,status:504,code:'SOURCE_TIMEOUT'},
 ]})
 const executeTool=vi.fn(async(call:{name:string})=>call.name==='execute_sql'
  ?{output,summary:'查询数据'}:{output:'Saved PDF',summary:'修改原文',mutated:true})
 const skill={id:'pdf-with-sources',systemPrompt:'Query data and edit PDF',tools:[
  {name:'execute_sql',description:'Query',inputSchema:{type:'object'}},
  {name:'edit_text',description:'Edit',inputSchema:{type:'object'}},
 ],executeTool}
 const assistant={...(f.assistant as object),extraSkills:[skill]} as never
 f.stream.mockImplementation((_input,callbacks)=>{
  const turn=f.stream.mock.calls.length
  if(turn===1)callbacks.onToolCall({id:'query',name:'execute_sql',input:{sourceId:'rj',queries:['SELECT sum(amount) AS amount FROM sales','SELECT count(*) FROM sales']}})
  else if(turn===2)callbacks.onToolCall({id:'edit',name:'edit_text',input:{text:'42'}})
  else callbacks.onDelta('已保存修改，另一条查询超时')
  callbacks.onDone();return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh',onLocalEditDone})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'查询并写入 PDF');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 expect(executeTool).toHaveBeenCalledTimes(2)
 expect(onLocalEditDone).toHaveBeenCalledOnce()
 expect(f.host.querySelector('.ai-execution-record')).toBeNull()
 expect(f.host.textContent).toContain('已保存修改，另一条查询超时')
 const modelResults=f.stream.mock.calls[1]![0].messages.flatMap((message:{results?:{output:string}[]})=>message.results??[])
 expect(modelResults[0].output).toBe(output)
 expect(f.stream).toHaveBeenCalledTimes(3)
 expect(onLocalEditDone).toHaveBeenCalledOnce()
})

test('PDF explains the step limit on the partial reply and accepts a follow-up',async()=>{
 const f=fixture()
 const assistant={...(f.assistant as object),extraSkills:[{
  id:'pdf',systemPrompt:'Read pages',tools:[{name:'read_page',description:'Read',inputSchema:{type:'object'}}],
  executeTool:({input}:{input:{page:number}})=>({output:String(input.page),summary:'Read page '+input.page}),
 }]} as never
 f.stream.mockImplementation((request,callbacks)=>{
  const turn=f.stream.mock.calls.length
  if(turn<=DEFAULT_MAX_TURNS)callbacks.onToolCall({id:'read'+turn,name:'read_page',input:{page:turn}})
  else if(!request.tools.length)callbacks.onDelta('Reviewed the first batch.')
  else callbacks.onDelta('Review complete.')
  callbacks.onDone();return {cancel(){}}
 })
 const send=(text:string,nonce:number)=>act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'en',preset:{text,nonce}})))
 await send('Review the PDF',1)
 const reply=f.host.querySelector('.ai-msg-assistant')!
 expect(reply.textContent).toContain('Reviewed the first batch.')
 expect(reply.querySelector('[role="alert"]')?.textContent).toMatch(/step limit.*continue/)
 await send('continue',2)
 expect(f.host.querySelectorAll('.ai-msg-assistant')[1]?.textContent).toContain('Review complete.')
 expect(reply.querySelector('[role="alert"]')).not.toBeNull()
})

test.each(['','   '])('PDF shows a completed reply with no visible text',async output=>{
 const f=fixture()
 f.stream.mockImplementation((_input,callbacks)=>{
  if(output)callbacks.onDelta(output)
  callbacks.onDone()
  return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en',preset:{text:'Review',nonce:1}})))
 expect(f.host.querySelector('.ai-msg-assistant')?.textContent).toBe('(no reply)')
 expect(f.host.querySelector('.ai-typing')).toBeNull()
})

test('PDF keeps partial text visible and explains a model output limit',async()=>{
 const f=fixture()
 const onLocalEditDone=vi.fn()
 f.stream.mockImplementation((_input,callbacks)=>{
  callbacks.onDelta('这是未完成的摘要')
  callbacks.onStopReason?.('max_tokens')
  callbacks.onDone()
  return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'zh',onLocalEditDone})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'总结 PDF');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 expect(f.host.textContent).toContain('这是未完成的摘要')
 expect(f.host.querySelector('[role="alert"]')?.textContent).toMatch(/长度上限.*分段/)
 expect(f.stream).toHaveBeenCalledOnce()
 expect(onLocalEditDone).not.toHaveBeenCalled()
})

test.each([false,true])('a completed Harness task resumes when the PDF becomes ready without another task event (stale tasks: %s)',async stale=>{
 const f=fixture();let ready=false
 const checkpoint={chatTurnId:'existing-turn',userIndex:0,turns:0,executedCalls:[],messages:[
  {role:'user',text:'更新 PDF'},{role:'assistant',text:'',toolCalls:[{id:'task-call',name:'delegate_agent_task',input:{instruction:'检查代码'}}]},
 ]}
 const resume=vi.fn(async(id:string)=>{
  if(id==='expired')throw Error('Harness continuation unavailable')
  return {modelId:'model-a',revision:'rev-a',checkpoint,result:{id:'task-call',name:'delegate_agent_task',output:'检查结果'}}
 })
 const fileChat={resume:vi.fn(async()=>({finish:vi.fn(),text:vi.fn()}))}
 const tasks=[
  ...(stale?[{id:'removed-1',continuationModelId:'old-model'},{id:'removed-2',continuationModelId:'old-model'},{id:'expired',continuationModelId:'model-a'}]:[]),
  {id:'task',continuationModelId:'model-a'},
 ]
 const assistant={...(f.assistant as object),catalog:{entries:[{id:'model-a'}]},fileChat,
  coding:{snapshot:()=>tasks,subscribe:()=>()=>{},resume},continuationRevision:()=>ready?'rev-a':undefined,
 } as never
 const render=(context:string)=>act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh',context})))
 await render('loading');expect(resume).not.toHaveBeenCalled()
 ready=true;await render('ready')
 expect(f.stream).toHaveBeenCalledOnce()
 expect(f.stream.mock.calls[0]![0].messages.at(-1)).toEqual({role:'tool',results:[{id:'task-call',name:'delegate_agent_task',output:'检查结果'}]})
 expect(resume.mock.calls.map(([id])=>id)).toEqual(stale?['expired','task']:['task'])
 expect(fileChat.resume).toHaveBeenCalledOnce()
})

test.each([false,true])('an interrupted Office turn restores the draft only before tool execution (tool started: %s)',async mutated=>{
 const f=fixture()
 const executeTool=vi.fn(async()=>({output:'Changed PDF',summary:'Edit',mutated:true}))
 const skill={id:'pdf-edit',systemPrompt:'Edit PDF',tools:[{name:'edit_text',description:'Edit',inputSchema:{type:'object'}}],executeTool}
 const assistant={...(f.assistant as object),extraSkills:[skill]} as never
 f.stream.mockImplementation((_input,callbacks)=>{
  if(mutated&&f.stream.mock.calls.length===1)callbacks.onToolCall({id:'edit',name:'edit_text',input:{}})
  else if(f.stream.mock.calls.length===(mutated?2:1))callbacks.onError('AI stream unavailable')
  else callbacks.onDelta('连接已恢复')
  callbacks.onDone()
  return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'更新 PDF');input.dispatchEvent(new Event('input',{bubbles:true}))})
 const send=()=>act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 await send()
 expect(f.host.querySelector((mutated?'.ai-msg-assistant':'.ai-msg-user')+' [role="alert"]')?.textContent).toContain('AI stream unavailable')
 expect(executeTool).toHaveBeenCalledTimes(mutated?1:0)
 expect(input.value).toBe(mutated?'':'更新 PDF')
 expect(f.stream).toHaveBeenCalledTimes(mutated?2:1)
 if(!mutated){
  await send()
  expect(f.host.textContent).toContain('连接已恢复')
  expect(f.host.querySelector('[role="alert"]')).toBeNull()
  const messages=f.stream.mock.calls.at(-1)![0].messages
  expect(messages.filter((message:{role:string;text:string})=>message.role==='user'&&message.text==='更新 PDF')).toHaveLength(1)
 }
})

test.each([true,false])('retry uses the failed message selection snapshot (originally selected: %s)',async selected=>{
 const f=fixture()
 let selection=selected?{quote:{label:'Page 1',text:'original'},context:'Originally selected text'}:null
 f.stream.mockImplementation((_input,callbacks)=>{
  if(f.stream.mock.calls.length===1)callbacks.onError('Unavailable')
  else callbacks.onDelta('Done')
  callbacks.onDone();return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en',getSelection:()=>selection,preset:{text:'Review',nonce:1}})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Later draft');input.dispatchEvent(new Event('input',{bubbles:true}))})
 selection={quote:{label:'Page 2',text:'replacement'},context:'Replacement selection'}
 const retry=f.host.querySelector<HTMLButtonElement>('.ai-retry-btn')!
 expect(retry.textContent).toBe('Retry')
 await act(async()=>retry.click())
 const request=f.stream.mock.calls[1]![0].messages.at(-1).text
 expect(request.includes('Originally selected text')).toBe(selected)
 expect(request).not.toContain('Replacement selection')
 expect(request).not.toContain('Later draft')
 expect(input.value).toBe('Later draft')
 expect(f.host.querySelectorAll('.ai-msg-user')[1]?.querySelector('.ai-msg-scope-text')?.textContent).toBe(selected?'original':undefined)
})

test('an interrupted PDF request stays retryable while the user edits another draft',async()=>{
 const f=fixture()
 f.stream.mockImplementation(()=>({cancel(){}}))
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en',preset:{text:'First request',nonce:1}})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Keep writing')
  input.dispatchEvent(new Event('input',{bubbles:true}))
 })
 for(let attempt=0;attempt<2;attempt++){
  await act(async()=>f.stream.mock.calls[attempt]![1].onError('Temporary failure'))
  expect(input.value).toBe('Keep writing')
  const buttons=f.host.querySelectorAll<HTMLButtonElement>('.ai-retry-btn')
  expect(buttons).toHaveLength(1)
  await act(async()=>buttons[0]!.click())
  expect(f.stream.mock.calls[attempt+1]![0].messages.at(-1).text).toContain('First request')
  expect(input.value).toBe('Keep writing')
 }
 await act(async()=>{const cb=f.stream.mock.calls[2]![1];cb.onDelta('Recovered');cb.onDone()})
 expect(f.host.querySelector('.ai-retry-btn')).toBeNull()
})

test('PDF keeps each failed request and its reason together until that request is retried',async()=>{
 const f=fixture()
 f.stream.mockImplementation((_input,callbacks)=>{
  const n=f.stream.mock.calls.length
  if(n<3)callbacks.onError('Failure '+n)
  else callbacks.onDelta('Recovered')
  callbacks.onDone();return {cancel(){}}
 })
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'en',preset:{text:'First question',nonce:1}})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'Second question')
  input.dispatchEvent(new Event('input',{bubbles:true}))
 })
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click())
 const failed=Array.from(f.host.querySelectorAll('.ai-msg-user'))
 expect(failed.map(row=>row.querySelector('[role="alert"]')?.textContent)).toEqual(['Failure 1','Failure 2'])
 await act(async()=>failed[0]!.querySelector<HTMLButtonElement>('.ai-retry-btn')!.click())
 expect(Array.from(f.host.querySelectorAll('[role="alert"]'),node=>node.textContent)).toEqual(['Failure 2'])
 expect(input.value).toBe('Second question')
})

test('closing the shared assistant cancels an in-flight tool before its result can continue the conversation',async()=>{
 const f=fixture();let signal:AbortSignal|undefined,release!:(value:any)=>void
 f.stream.mockImplementation((_input,callbacks)=>{callbacks.onToolCall({id:'image',name:'generate_image',input:{prompt:'Draw'}});callbacks.onDone();return {cancel(){}}})
 const skill={id:'pending-media',systemPrompt:'Generate images',tools:[{name:'generate_image',description:'Generate',inputSchema:{type:'object'}}],executeTool:vi.fn((_call,activeSignal)=>{signal=activeSignal;return new Promise(resolve=>release=resolve)})}
 const assistant={...(f.assistant as object),extraSkills:[skill]} as never
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'生成图片');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 await vi.waitFor(()=>expect(skill.executeTool).toHaveBeenCalledOnce())
 await act(async()=>f.root.render(null))
 expect(signal?.aborted).toBe(true)
 await act(async()=>release({output:'Late image',summary:'Image'}))
 expect(f.stream).toHaveBeenCalledOnce()
})

test('Office automatically delegates coding to a harness without an execution picker',async()=>{
 const f=fixture(true);await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'zh'})))
 expect(f.host.querySelector('.assistant-execution-picker,.assistant-execution-menu,[data-select-target^="harness:"]')).toBeNull()
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'检查代码');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 await vi.waitFor(()=>expect(f.run).toHaveBeenCalledOnce())
 await vi.waitFor(()=>expect(f.stream).toHaveBeenCalledTimes(2))
 expect(f.stream).toHaveBeenCalledTimes(2)
 expect(f.stream.mock.calls[0]?.[0].messages.at(-1)?.text).toContain('检查代码')
 expect(f.run).toHaveBeenCalledWith({instruction:'检查代码'},expect.any(AbortSignal))
 expect(f.host.textContent).toContain('检查完成')
})

test.each([false,true])('shared assistant derives PDF permissions from the offered source skill (writer: %s)',async writer=>{
 const f=fixture()
 const sourceSkill={id:'pdf-test',systemPrompt:writer?'Use edit_text to edit this PDF; only successful saves confirm mutations.':'This PDF is read-only. Editing and saving are unavailable.',tools:[{name:writer?'edit_text':'read_pages',description:'PDF tool',inputSchema:{type:'object'}}],executeTool:vi.fn(async()=>({output:'Confirmed',summary:'PDF tool',mutated:writer}))}
 const assistant={...(f.assistant as object),extraSkills:[sourceSkill]} as never
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'处理文档');input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 expect(f.stream).toHaveBeenCalledOnce()
 const request=f.stream.mock.calls[0]![0]
 expect(request.system).toMatch(/only.*(provided|offered).*tools/i)
 expect(request.system).toMatch(/(edit|sav).*successful tool result/i)
 expect(request.tools.map((tool:{name:string})=>tool.name)).toEqual([writer?'edit_text':'read_pages'])
 if(writer)expect(request.system).not.toMatch(/You are read-only|never claim to edit/)
 else expect(request.system).toContain('Editing and saving are unavailable.')
})

test('assistant dock collapse preserves the draft and returns focus when reopened',async()=>{
 const f=fixture();await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'保留这份草稿');input.dispatchEvent(new Event('input',{bubbles:true}))})
 const collapse=f.host.querySelector<HTMLButtonElement>('[aria-label="收起 AI 助手"]')!
 expect(collapse).not.toBeNull()
 await act(async()=>collapse.click())
 expect(f.host.querySelector('.shared-editor-assistant')?.hasAttribute('hidden')).toBe(true)
 const expand=f.host.querySelector<HTMLButtonElement>('[aria-label="展开 AI 助手"]')!
 expect(document.activeElement).toBe(expand)
 await act(async()=>expand.click())
 expect(input.value).toBe('保留这份草稿');expect(document.activeElement).toBe(input)
 expect(f.stream).not.toHaveBeenCalled()
})

test('a channel continuation uses the current editor context after a selection change',async()=>{
 const f=fixture()
 let handlers:{continue(instruction:string,token:string):boolean}|undefined
 const assistant={...(f.assistant as object),control:{
  register(value:NonNullable<typeof handlers>){handlers=value;return ()=>{}},
 }} as never
 const render=(context:string)=>act(async()=>f.root.render(h(SharedEditorAssistant,{assistant,lang:'zh',context})))
 await render('第 1 页')
 await render('第 2 页')
 await act(async()=>{expect(handlers!.continue('概括当前页','turn')).toBe(true)})
 expect(f.stream.mock.calls[0]![0].messages.at(-1).text).toContain('第 2 页')
})

test('rejected delegation removes the unsent message and preserves the original draft',async()=>{
 const f=fixture()
 f.workspace.select('harness:codex')
 f.run.mockRejectedValueOnce(Error('unavailable'))
 await act(async()=>f.root.render(h(SharedEditorAssistant,{assistant:f.assistant,lang:'zh'})))
 const input=f.host.querySelector('textarea')!
 const draft=' 检查代码 '
 await act(async()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,draft);input.dispatchEvent(new Event('input',{bubbles:true}))})
 await act(async()=>f.host.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
 expect(f.host.querySelector('.ai-msg-user')).toBeNull()
 expect(input.value).toBe(draft)
})
