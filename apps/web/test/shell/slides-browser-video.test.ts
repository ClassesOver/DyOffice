import {expect,test,vi} from 'vitest'
import {createBrowserVideoFiles} from '../../src/editors/slides-browser-video'

test('browser MP4 output applies positioned rewrites across block boundaries',async()=>{
  const download=vi.fn()
  const {api,active}=createBrowserVideoFiles(()=>true,download)
  const name=await api.pickExportVideoPath('Deck?.mp4')
  expect(name).toBe('Deck_.mp4')
  const id=await api.videoFileOpen(name!)
  const tail=1024*1024-2
  await api.videoFileWrite({id,position:tail,data:Uint8Array.of(1,2,3,4)})
  await api.videoFileWrite({id,position:tail+1,data:Uint8Array.of(9,8)})
  await api.videoFileClose(id,false)
  expect(active()).toBe(false)
  const [blob,filename]=download.mock.calls[0] as [Blob,string]
  expect(filename).toBe('Deck_.mp4')
  expect(blob.type).toBe('video/mp4')
  expect(blob.size).toBe(tail+4)
  const reader=new FileReader()
  const tailBytes=await new Promise<ArrayBuffer>((resolve,reject)=>{
    reader.onload=()=>resolve(reader.result as ArrayBuffer)
    reader.onerror=reject
    reader.readAsArrayBuffer(blob.slice(tail))
  })
  expect([...new Uint8Array(tailBytes)]).toEqual([1,9,8,4])
})

test('discard, overflow, and lost authorization never download partial video',async()=>{
  const download=vi.fn()
  let allowed=true
  const {api,active}=createBrowserVideoFiles(()=>allowed,download)
  let id=await api.videoFileOpen('cancelled.mp4')
  await api.videoFileClose(id,true)
  expect(active()).toBe(false)
  id=await api.videoFileOpen('oversized.mp4')
  await expect(api.videoFileWrite({id,position:128*1024*1024,data:Uint8Array.of(1)})).rejects.toThrow('128 MiB')
  expect(active()).toBe(false)
  id=await api.videoFileOpen('revoked.mp4')
  await api.videoFileWrite({id,position:0,data:Uint8Array.of(1,2,3)})
  allowed=false
  await expect(api.videoFileClose(id,false)).rejects.toThrow('no longer active')
  expect(active()).toBe(false)
  expect(download).not.toHaveBeenCalled()
})

test('streams positioned MP4 writes past the download limit to the selected file',async()=>{
  const stream={write:vi.fn(),close:vi.fn(),abort:vi.fn()}
  const pick=vi.fn().mockResolvedValue({name:'My film.mp4',createWritable:async()=>stream})
  vi.stubGlobal('showSaveFilePicker',pick)
  try{
    const download=vi.fn(),{api,active,pickVideoSaveFile}=createBrowserVideoFiles(()=>true,download)
    const target=await pickVideoSaveFile!('CON.'+'映'.repeat(82)+'🎬.mp4')
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({suggestedName:'_CON.'+'映'.repeat(82)+'.mp4'}))
    expect(target?.name).toBe('My film.mp4')
    const id=target!.id
    const data=Uint8Array.of(1,2,3)
    await api.videoFileWrite({id,position:135*1024*1024,data})
    await api.videoFileWrite({id,position:0,data})
    expect(stream.write.mock.calls.map(([op])=>op.position)).toEqual([135*1024*1024,0])
    await api.videoFileClose(id,false)
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(stream.abort).not.toHaveBeenCalled()
    expect(active()).toBe(false)
    expect(download).not.toHaveBeenCalled()
  }finally{vi.unstubAllGlobals()}
})

test('aborts selected files on cancellation, loss of access and disposal during open',async()=>{
  let allowed=true
  const stream={write:vi.fn(),close:vi.fn(),abort:vi.fn().mockResolvedValue(undefined)}
  const handle={name:'Existing.mp4',createWritable:vi.fn().mockResolvedValue(stream)}
  vi.stubGlobal('showSaveFilePicker',vi.fn().mockResolvedValue(handle))
  try{
    const {api,dispose,pickVideoSaveFile}=createBrowserVideoFiles(()=>allowed)
    const first=await pickVideoSaveFile!('One.mp4')
    await api.videoFileClose(first!.id,true)
    const second=await pickVideoSaveFile!('Two.mp4')
    allowed=false
    await expect(api.videoFileClose(second!.id,false)).rejects.toThrow()
    allowed=true
    let opened!:()=>void
    handle.createWritable.mockImplementationOnce(()=>new Promise(resolve=>{opened=()=>resolve(stream)}))
    const pending=pickVideoSaveFile!('Three.mp4')
    await vi.waitFor(()=>expect(opened).toBeTypeOf('function'))
    dispose()
    opened()
    await expect(pending).resolves.toBeNull()
    expect(stream.abort).toHaveBeenCalledTimes(3)
    expect(stream.close).not.toHaveBeenCalled()
  }finally{vi.unstubAllGlobals()}
})
