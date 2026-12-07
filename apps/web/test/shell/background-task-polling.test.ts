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
