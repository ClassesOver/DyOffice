import {expect,test,vi} from 'vitest'
import {createElement as h,act} from 'react'
import {createRoot} from 'react-dom/client'
import {BackgroundTasksPage} from '../../src/shell/BackgroundTasksPage'

const task={taskId:'task',conversationId:'channel',fileId:'file',fileName:'预算.docx',createdAt:'2026-11-19T00:00:00Z',state:'running',savedRevision:'saved-version',instruction:'预算'}
const page=(state:string)=>({items:[{...task,state}],nextCursor:null})

test.each([false,true])('background task polling waits for a slow request and can recover from rejection (%s)',async reject=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let complete!:()=>void
 const request=vi.fn().mockResolvedValueOnce(page('running')).mockImplementationOnce(()=>new Promise((resolve,fail)=>{
  complete=()=>{if(reject)fail(Error('transient read failure'));else resolve(page('succeeded'))}
 })).mockResolvedValue(page('succeeded'))
 try{
  await act(async()=>root.render(h(BackgroundTasksPage,{request:request as never,onOpenDocument:async()=>{},onOpenChannel:()=>{}})))
  expect(host.querySelector('.background-state')?.getAttribute('data-state')).toBe('running')
  await act(async()=>vi.advanceTimersByTimeAsync(6000))
  expect(request).toHaveBeenCalledTimes(2)
  await act(async()=>complete())
  if(reject){
   expect(host.querySelector('.background-state')?.getAttribute('data-state')).toBe('running')
   await act(async()=>vi.advanceTimersByTimeAsync(3000))
   expect(request).toHaveBeenCalledTimes(3)
  }
  expect(host.querySelector('.background-state')?.getAttribute('data-state')).toBe('succeeded')
  await act(async()=>vi.advanceTimersByTimeAsync(6000))
  expect(request).toHaveBeenCalledTimes(reject?3:2)
 }finally{
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})

test.each([false,true])('newer task detail survives late poll completion or rejection (%s)',async reject=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let listReads=0,detailReads=0,complete:(()=>void)|undefined
 const request=vi.fn(async(path:string)=>{
  if(path.endsWith('/background-tasks'))return page(++listReads<3?'running':'succeeded')
  if(path.endsWith('/background-tasks/task')){
   if(++detailReads===1)return task
   if(detailReads===2)return new Promise((resolve,fail)=>{
    complete=()=>{if(reject)fail(Error('late read failure'));else resolve(task)}
   })
   return {...task,state:'succeeded',summary:'Verified result: 42'}
  }
  throw Error('Unexpected path: '+path)
 })
 try{
  await act(async()=>root.render(h(BackgroundTasksPage,{request:request as never,onOpenDocument:async()=>{},onOpenChannel:()=>{}})))
  const button=(label:string)=>Array.from(host.querySelectorAll('button')).find(node=>node.textContent===label)!
  const detail=()=>host.querySelector('.background-task-detail')
  await act(async()=>button('查看结果').click())
  expect(detail()?.querySelector('h3')?.textContent).toContain('执行中')
  await act(async()=>vi.advanceTimersByTimeAsync(3000))
  expect(detailReads).toBe(2)
  await act(async()=>button('刷新').click())
  expect(detailReads).toBe(3)
  expect(detail()?.textContent).toContain('Verified result: 42')
  await act(async()=>complete?.())
  expect(detail()?.querySelector('h3')?.textContent).toContain('已完成')
  expect(detail()?.textContent).toContain('Verified result: 42')
 }finally{
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})

test.each(['recover','close','not found','retry fails'])('selected result survives a transient final detail failure (%s)',async outcome=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let listReads=0,detailReads=0
 const request=vi.fn(async(path:string)=>{
  if(path.endsWith('/background-tasks'))return page(++listReads===1?'running':'succeeded')
  if(path.endsWith('/background-tasks/task')){
   if(++detailReads===1)return task
   if(detailReads===2&&outcome==='not found')throw Object.assign(Error('not found'),{status:404})
   if(detailReads===2||outcome==='retry fails')throw Object.assign(Error('transient read failure'),{status:503})
   return {...task,state:'succeeded',summary:'Verified result: 42'}
  }
  throw Error('Unexpected path: '+path)
 })
 try{
  await act(async()=>root.render(h(BackgroundTasksPage,{request:request as never,onOpenDocument:async()=>{},onOpenChannel:()=>{}})))
  const button=(label:string)=>Array.from(host.querySelectorAll('button')).find(node=>node.textContent===label)!
  const detail=()=>host.querySelector('.background-task-detail')
  await act(async()=>button('查看结果').click())
  await act(async()=>vi.advanceTimersByTimeAsync(3000))
  expect(host.querySelector('.background-state')?.getAttribute('data-state')).toBe('succeeded')
  if(outcome==='not found')expect(detail()).toBeNull()
  else expect(detail()?.textContent).toContain('正在重试')
  if(outcome==='close')await act(async()=>button('关闭详情').click())
  await act(async()=>vi.advanceTimersByTimeAsync(6000))
  expect(listReads).toBe(2)
  expect(detailReads).toBe(outcome==='close'||outcome==='not found'?2:3)
  if(outcome==='recover'){
   expect(detail()?.querySelector('h3')?.textContent).toContain('已完成')
   expect(detail()?.textContent).toContain('Verified result: 42')
   expect(detail()?.textContent).not.toContain('正在重试')
  }else if(outcome==='retry fails'){
   expect(detail()?.textContent).toContain('请点击刷新')
  }else expect(detail()).toBeNull()
 }finally{
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})

test('automatic refresh does not start another list read while selected detail is pending',async()=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let listReads=0,detailReads=0,complete:()=>void=()=>{}
 const request=vi.fn(async(path:string)=>{
  if(path.endsWith('/background-tasks')){listReads++;return page('running')}
  if(path.endsWith('/background-tasks/task')){
   if(++detailReads===2)return new Promise(resolve=>{complete=()=>resolve(task)})
   return task
  }
  throw Error('Unexpected path: '+path)
 })
 try{
  await act(async()=>root.render(h(BackgroundTasksPage,{request:request as never,onOpenDocument:async()=>{},onOpenChannel:()=>{}})))
  const show=Array.from(host.querySelectorAll('button')).find(node=>node.textContent==='查看结果')!
  await act(async()=>show.click())
  await act(async()=>vi.advanceTimersByTimeAsync(3000))
  expect([listReads,detailReads]).toEqual([2,2])
  await act(async()=>vi.advanceTimersByTimeAsync(3000))
  expect([listReads,detailReads]).toEqual([2,2])
  await act(async()=>complete())
  await act(async()=>vi.advanceTimersByTimeAsync(3000))
  expect([listReads,detailReads]).toEqual([3,3])
 }finally{
  await act(async()=>complete())
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})
