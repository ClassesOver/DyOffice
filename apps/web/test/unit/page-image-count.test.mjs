import test from 'node:test'
import assert from 'node:assert/strict'
import {writePageImageFolder} from '../../src/editors/page-image-folder.ts'
import {downloadSlidesImages,writeSlideImageFolder} from '../../src/editors/slides-image-download.ts'

async function* images(count){
 for(let i=0;i<count;i++)yield 'iVBORw0KGgo='
}

for(const count of [1,3]){
 test(`PNG archive rejects ${count} rendered images for two requested pages`,async()=>{
  await assert.rejects(downloadSlidesImages('deck','png',2,images(count),new AbortController().signal),/expected 2 images/i)
 })

 test(`folder export reports completed pages when the renderer supplies ${count} of two images`,async()=>{
  const written=[]
  const directory={name:'Pictures',async getFileHandle(name,options){
   if(!options?.create)throw new DOMException('Missing','NotFoundError')
   return {async createWritable(){return {async write(){},async close(){written.push(name)}}}}
  }}
  const saved=Math.min(count,2)
  await assert.rejects(writeSlideImageFolder(directory,'deck','png',2,images(count),()=>{},'en'),error=>{
   assert.ok(error.message.includes(`Saved ${saved} / 2 images to Pictures.`))
   assert.match(error.message,/expected 2 images/i)
   assert.ok(!error.message.includes('undefined'))
   return true
  })
  assert.deepEqual(written,['deck-01.png','deck-02.png'].slice(0,saved))
 })
}

async function* image(data='new page'){yield new Blob([data])}
function directoryWith(entries) {
 const files=new Map(entries), writable=[]
 return {files,writable,directory:{name:'Pictures',async getFileHandle(name,{create=false}={}){
  if(!files.has(name)&&!create)throw new DOMException('Missing','NotFoundError')
  return {async createWritable(){
   writable.push(name)
   let next
   return {async write(blob){next=await blob.text()},async close(){files.set(name,next)},async abort(){}}
  }}
 }}}
}

test('folder export leaves the old bytes intact and uses the next free numbered name',async()=>{
 const {directory,files,writable}=directoryWith([['Quarterly-p2.png','original'],['Quarterly (2)-p2.png','previous export']])
 await writePageImageFolder(directory,['Quarterly-p2.png'],image(),()=>{},'en')
 assert.equal(files.get('Quarterly-p2.png'),'original')
 assert.equal(files.get('Quarterly (2)-p2.png'),'previous export')
 assert.equal(files.get('Quarterly (3)-p2.png'),'new page')
 assert.deepEqual(writable,['Quarterly (3)-p2.png'])
})

test('fallback keeps the original page number and fits a Unicode name within 255 bytes',async()=>{
 const stem='界'.repeat(80)+'📈📈'
 const name=stem+'-p9.jpg'
 const {directory,files,writable}=directoryWith([[name,'original']])
 await writePageImageFolder(directory,[name],image(),()=>{},'en')
 assert.equal(files.get(name),'original')
 assert.equal(writable.length,1)
 assert.match(writable[0],/ \(2\)-p9\.jpg$/)
 assert.ok(Buffer.byteLength(writable[0])<=255)
 assert.ok(!/\p{Cs}/u.test(writable[0]))
})

test('folder lookup failure does not authorize a write',async()=>{
 const {directory,writable}=directoryWith([])
 const handle=directory.getFileHandle
 directory.getFileHandle=async(name,options)=>{
  if(!options?.create)throw new DOMException('Permission lost','NotAllowedError')
  return handle(name,options)
 }
 await assert.rejects(writePageImageFolder(directory,['Quarterly-p2.png'],image(),()=>{},'en'),/Saved 0 \/ 1.*Permission lost/)
 assert.deepEqual(writable,[])
})


test('parallel folder exports preserve both payloads through the lock and stream close',async()=>{
 const property=Object.getOwnPropertyDescriptor(globalThis,'navigator')
 const lockNames=[]
 let tail=Promise.resolve()
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request(name,write){
  lockNames.push(name)
  const result=tail.then(write)
  tail=result.catch(()=>{})
  return result
 }}}})
 try{
  const original='Quarterly-p2.png',second='Quarterly (2)-p2.png',third='Quarterly (3)-p2.png'
  const {directory,files}=directoryWith([[original,'original']])
  const read=directory.getFileHandle.bind(directory)
  let began,release
  const firstWriting=new Promise(resolve=>{began=resolve})
  const closeAllowed=new Promise(resolve=>{release=resolve})
  let writers=0
  const probed=[]
  directory.getFileHandle=async(name,options)=>{
   if(!options?.create){probed.push(name);return read(name,options)}
   const handle=await read(name,options)
   const writable=handle.createWritable.bind(handle)
   handle.createWritable=async()=>{
    const stream=await writable()
    if(++writers===1){
     const close=stream.close.bind(stream)
     stream.close=async()=>{began();await closeAllowed;await close()}
    }
    return stream
   }
   return handle
  }
  const a=writePageImageFolder(directory,[original],image('A'),()=>{},'en')
  await firstWriting
  const b=writePageImageFolder(directory,[original],image('B'),()=>{},'en')
  await new Promise(resolve=>setImmediate(resolve))
  const probesBeforeClose=[...probed]
  release()
  await Promise.all([a,b])
  assert.deepEqual(probesBeforeClose,[original,second])
  assert.deepEqual([...files],[[original,'original'],[second,'A'],[third,'B']])
  assert.equal(lockNames.length,2)
  assert.equal(lockNames[0],lockNames[1])
 }finally{
  if(property)Object.defineProperty(globalThis,'navigator',property)
  else delete globalThis.navigator
 }
})

test('a failed folder write releases the queue for a later export',async()=>{
 const {directory,files}=directoryWith([['Quarterly-p2.png','original']])
 const read=directory.getFileHandle.bind(directory)
 let first=true
 directory.getFileHandle=async(name,options)=>{
  const handle=await read(name,options)
  if(!options?.create||!first)return handle
  first=false
  return {async createWritable(){return {
   async write(){throw new Error('disk full')},
   async abort(){},
  }}}
 }
 const [failed,next]=await Promise.allSettled([
  writePageImageFolder(directory,['Quarterly-p2.png'],image('A'),()=>{},'en'),
  writePageImageFolder(directory,['Quarterly-p2.png'],image('B'),()=>{},'en'),
 ])
 assert.equal(failed.status,'rejected')
 assert.match(failed.reason.message,/disk full/)
 assert.equal(next.status,'fulfilled')
 assert.deepEqual([...files],[['Quarterly-p2.png','original'],['Quarterly (2)-p2.png','B']])
})
