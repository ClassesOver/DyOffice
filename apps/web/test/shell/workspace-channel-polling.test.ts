import {expect,test,vi} from 'vitest'
import {createElement as h,act} from 'react'
import {createRoot} from 'react-dom/client'
import {AssistantChannelsPage} from '../../src/shell/AssistantChannelsPage'

vi.mock('@genoffice/ui',()=>({AssistantAvatar:()=>null}))
const channel={conversationId:'one',fileId:null,paused:false,members:[],applications:[],tasks:[]}

test.each([false,true])('channel initial refresh is not superseded by overlapping polling (%s)',async reject=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let snapshots=0,complete:(()=>void)|undefined
 const request=vi.fn(async(path:string)=>{
  if(path.endsWith('/channels'))return {items:[channel],nextCursor:null}
  if(path.endsWith('/channels/one')){
   if(++snapshots===1)return new Promise((resolve,fail)=>{
    complete=()=>{if(reject)fail(Error('temporary failure'));else resolve(channel)}
   })
   return {...channel,paused:true}
  }
  throw Error('Unexpected path: '+path)
 })
 try{
  await act(async()=>root.render(h(AssistantChannelsPage,{request:request as never,onOpenDocument:async()=>{},initialChannelId:'one'})))
  await act(async()=>vi.advanceTimersByTimeAsync(10000))
  expect(snapshots).toBe(1)
  await act(async()=>complete?.())
  if(reject)expect(host.querySelector('[role="alert"]')?.textContent).toContain('频道暂时无法加载')
  else expect(host.textContent).toContain('暂停协作')
  await act(async()=>vi.advanceTimersByTimeAsync(5000))
  expect(snapshots).toBe(2)
  expect(host.textContent).toContain('恢复协作')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(host.querySelector('nav button[aria-current="true"]')?.textContent).toContain('已暂停')
 }finally{
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})

test('a channel refresh does not clear an unrelated action failure',async()=>{
 vi.useFakeTimers()
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
 const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
 const host=document.createElement('div');document.body.append(host)
 const root=createRoot(host)
 let reads=0
 const request=vi.fn(async(path:string)=>{
  if(path.endsWith('/channels'))return {items:[channel],nextCursor:null}
  if(path.endsWith('/channels/one')){reads++;return channel}
  if(path.endsWith('/pause'))throw Error('pause failed')
  throw Error('Unexpected path: '+path)
 })
 try{
  await act(async()=>root.render(h(AssistantChannelsPage,{request:request as never,onOpenDocument:async()=>{},initialChannelId:'one'})))
  await act(async()=>Array.from(host.querySelectorAll('button')).find(button=>button.textContent==='暂停协作')!.click())
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('操作未完成')
  await act(async()=>vi.advanceTimersByTimeAsync(5000))
  expect(reads).toBe(2)
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('操作未完成')
 }finally{
  await act(async()=>root.unmount())
  host.remove();visibility.mockRestore();vi.unstubAllGlobals();vi.useRealTimers()
 }
})
