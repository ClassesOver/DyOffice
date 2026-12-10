import test from 'node:test'
import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import {createWebAttachments} from '../../src/editors/web-attachments.ts'

test('Web attachments parse text through GenOffice and provide the same paged read contract',async()=>{
 const requests=[]
 const client=createWebAttachments(async(path,method,body)=>{
  requests.push({path,method,body})
  const text=await body.text()
  return {ok:true,kind:'text',text,totalChars:text.length,truncated:false}
 })
 const path=client.getPathForFile(new File(['attachment body'],'notes.txt'))
 const added=await client.addAttachmentPaths([path])
 assert.equal(added.accepted[0].name,'notes.txt')
 assert.match(requests[0].path,/ai\/attachments\/parse\?name=notes.txt$/)
 assert.equal(requests[0].method,'POST')
 assert.deepEqual(await client.readAttachment(path,4,5),{ok:true,name:'notes.txt',totalChars:15,offset:4,text:'chmen'})
 client.dispose()
 assert.equal((await client.readAttachment(path)).ok,false)
})

test('Web attachment pages honor desktop read sizes and preserve the requested offset at EOF',async t=>{
 const text='a'.repeat(48_000)+'尾页'
 const client=createWebAttachments(async()=>({ok:true,kind:'text',text}))
 t.after(()=>client.dispose())
 const {accepted}=await client.addFiles([new File([text],'notes.txt')])
 const path=accepted[0].path
 assert.equal((await client.readAttachment(path)).text.length,24_000)
 const first=await client.readAttachment(path,0,60_000)
 assert.equal(first.text.length,48_000)
 const last=await client.readAttachment(path,first.offset+first.text.length,48_000)
 assert.equal(last.text,'尾页')
 const beyond=await client.readAttachment(path,50_000,48_000)
 assert.deepEqual(beyond,{ok:true,name:'notes.txt',totalChars:text.length,offset:50_000,text:''})
 assert.equal((await client.readAttachment(path,-1,0)).text,'a')
})

test('Web image attachments remain local and return the native multimodal image shape',async()=>{
 const client=createWebAttachments(async()=>{throw new Error('image bytes must not upload for parsing')})
 const path=client.getPathForFile(new File([Uint8Array.from([0x89,0x50,0x4e,0x47])],'chart.png',{type:'image/png'}))
 const added=await client.addAttachmentPaths([path])
 assert.equal(added.accepted[0].ext,'png')
 assert.deepEqual(await client.readAttachmentImage(path),{ok:true,base64:'iVBORw==',mime:'image/png'})
 client.dispose()
})

test('Web attachments reject a partial preview without a verified full text length',async()=>{
 const client=createWebAttachments(async()=>({ok:true,kind:'text',text:'partial',truncated:true}))
 const path=client.getPathForFile(new File(['full source'],'large.txt'))
 const result=await client.addAttachmentPaths([path])
 assert.deepEqual(result,{accepted:[],rejected:['large.txt: extracted text exceeds the Web attachment limit.']})
 const mismatch=createWebAttachments(async()=>({ok:true,kind:'text',text:'wrong',totalChars:11,truncated:true}))
 assert.deepEqual(await mismatch.addFiles([new File(['full source'],'large.txt')]),result)
})


test('truncated XLSX retains the original file for merge without claiming complete extracted text',async()=>{
 const file=new File(['full workbook bytes'],'large.XLSX')
 const client=createWebAttachments(async()=>({ok:true,kind:'text',text:'partial',truncated:true}))
 const path=client.getPathForFile(file)
 assert.deepEqual(await client.addAttachmentPaths([path]),{accepted:[{path,name:file.name,ext:'xlsx',sizeBytes:file.size}],rejected:[]})
 assert.equal(await client.getFileForPath(path),file)
 const read=await client.readAttachment(path)
 assert.equal(read.ok,false)
 assert.equal(read.truncated,true)
 assert.match(read.error,/partial.*text.*original.*merge/i)
})

test('outside Excel only XLSX is retained on truncation, with parse and upload limits intact',async()=>{
 for(const name of ['book.xls','book.xlsm','report.docx','report.pdf']){
  const client=createWebAttachments(async()=>({ok:true,kind:'text',text:'partial',truncated:true}))
  const path=client.getPathForFile(new File(['data'],name))
  assert.equal((await client.addAttachmentPaths([path])).accepted.length,0)
  assert.equal(await client.getFileForPath(path),null)
 }
 for(const result of [{ok:false,kind:'unsupported',error:'Unauthorized'},{ok:true,kind:'image',truncated:true}]){
  const client=createWebAttachments(async()=>result)
  const path=client.getPathForFile(new File(['data'],'book.xlsx'))
  assert.equal((await client.addAttachmentPaths([path])).accepted.length,0)
  assert.equal(await client.getFileForPath(path),null)
 }
 let requests=0
 const client=createWebAttachments(async()=>{requests++;throw new Error('must not parse')})
 for(const file of [new File(['x'],'book.exe'),new File([],'empty.xlsx'),new File([new Uint8Array(50*1024*1024+1)],'large.xlsx')]){
  const path=client.getPathForFile(file)
  assert.equal((await client.addAttachmentPaths([path])).accepted.length,0)
  assert.equal(await client.getFileForPath(path),null)
 }
 assert.equal(requests,0)
 const denied=createWebAttachments(async()=>{throw new Error('Unauthorized')})
 const path=denied.getPathForFile(new File(['x'],'book.xlsx'))
 assert.deepEqual(await denied.addAttachmentPaths([path]),{accepted:[],rejected:['Unauthorized']})
 assert.equal(await denied.getFileForPath(path),null)
})

test('Excel retains every supported merge input when its text preview is truncated',async()=>{
 const client=createWebAttachments(async()=>({ok:true,kind:'text',text:'partial',truncated:true}),'xlsx')
 const files=['xlsx','xlsm','xls','csv','tsv'].map(ext=>new File(['full source'],'large.'+ext))
 const paths=files.map(file=>client.getPathForFile(file))
 const {accepted,rejected}=await client.addAttachmentPaths(paths)
 assert.deepEqual(rejected,[])
 assert.deepEqual(accepted.map(item=>item.name),files.map(file=>file.name))
 for(const [index,path] of paths.entries()){
  assert.equal(await client.getFileForPath(path),files[index])
  assert.equal((await client.readAttachment(path)).truncated,true)
 }
})

test('retrying the same File after a transient parser failure registers a usable attachment',async()=>{
 let attempts=0
 const client=createWebAttachments(async()=>{
  if(++attempts===1)throw Error('Parser unavailable')
  return {ok:true,kind:'text',text:'recovered'}
 })
 const file=new File(['recovered'],'notes.txt')
 assert.deepEqual(await client.addFiles([file]),{accepted:[],rejected:['Parser unavailable']})
 const retry=await client.addFiles([file])
 assert.deepEqual(retry.rejected,[])
 assert.equal((await client.readAttachment(retry.accepted[0].path)).text,'recovered')
 assert.equal(attempts,2)
})

test('a later invalid file in a drop waits for its turn without an unhandled rejection',async()=>{
 const first=Promise.withResolvers()
 const client=createWebAttachments(()=>first.promise)
 const paths=[new File(['slow'],'first.txt'),new File(['x'],'second.xyz')].map(file=>client.getPathForFile(file))
 const adding=client.addAttachmentPaths(paths)
 await new Promise(resolve=>setImmediate(resolve))
 first.resolve({ok:true,kind:'text',text:'slow'})
 const {accepted,rejected}=await adding
 assert.deepEqual(accepted.map(item=>item.name),['first.txt'])
 assert.deepEqual(rejected,['second.xyz: unsupported file type'])
})

test('closing an editor during a batch stops later uploads and discards late results',async()=>{
 const slow=Promise.withResolvers(),uploaded=[]
 let uploadSignal
 const client=createWebAttachments(async(_path,_method,file,signal)=>{uploaded.push(file.name);uploadSignal=signal;return slow.promise})
 const adding=client.addFiles(['a.txt','b.txt'].map(name=>new File(['notes'],name)))
 client.dispose()
 assert.equal(uploadSignal.aborted,true)
 slow.resolve({ok:true,kind:'text',text:'notes'})
 const result=await adding
 assert.deepEqual(uploaded,['a.txt'])
 assert.deepEqual(result.accepted,[])
})

test('pasted images have distinguishable desktop-style names and keep their own bytes',async t=>{
 const client=createWebAttachments(async()=>{throw new Error('pasted images should stay in the browser')})
 t.after(()=>client.dispose())
 const first=Uint8Array.of(10,20),second=Uint8Array.of(30,40)
 const [one,two]=await Promise.all([first,second].map(bytes=>client.addPastedImage(bytes.buffer,'PNG')))
 const images=[one,two].map(result=>{
  assert.deepEqual(result.rejected,[])
  assert.equal(result.accepted.length,1)
  return result.accepted[0]
 })
 const names=images.map(image=>image.name)
 for(const name of names)assert.match(name,/^pasted-\d{8}-\d{6}-\d+\.png$/)
 assert.notEqual(names[0],names[1])
 for(const [index,image] of images.entries()){
  assert.deepEqual(await client.readAttachmentImage(image.path),{
   ok:true,mime:'image/png',base64:Buffer.from([first,second][index]).toString('base64'),
  })
 }
})

test('assistant paste gives clipboard bitmaps unique names while preserving named files and drops',async t=>{
 const client=createWebAttachments(async()=>{throw new Error('image bytes must stay local')})
 t.after(()=>client.dispose())
 const bitmap=(name,value)=>new File([Uint8Array.of(value)],name,{type:'image/png'})
 const first=bitmap('image.png',1),second=bitmap('',2),named=bitmap('revenue.png',3),drop=bitmap('image.png',4)
 const path=client.getPathForFile(first,'clipboard')
 const nativePanel=await client.addAttachmentPaths([path])
 const sharedPanel=await client.addFiles([second,named],'clipboard')
 assert.deepEqual(sharedPanel.rejected,[])
 const names=[nativePanel.accepted[0].name,sharedPanel.accepted[0].name]
 for(const name of names)assert.match(name,/^pasted-\d{8}-\d{6}-\d+\.png$/)
 assert.notEqual(...names)
 assert.equal(sharedPanel.accepted[1].name,'revenue.png')
 assert.equal((await client.addFiles([drop])).accepted[0].name,'image.png')
 assert.equal((await client.readAttachmentImage(path)).base64,'AQ==')
 assert.equal((await client.readAttachmentImage(sharedPanel.accepted[0].path)).base64,'Ag==')
})

test('closing the assistant settles its open picker and ignores a late file selection',async t=>{
 const dom=new JSDOM('')
 const previous=globalThis.document
 globalThis.document=dom.window.document
 t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;dom.window.close()})
 const uploads=[]
 const client=createWebAttachments(async(_path,_method,file)=>{
  uploads.push(file.name)
  return {ok:true,kind:'text',text:await file.text()}
 })
 const pick=()=>document.querySelector('input[type=file]')
 const select=(input,names)=>{
  Object.defineProperty(input,'files',{value:names.map(name=>new File([name],name))})
  input.dispatchEvent(new dom.window.Event('change'))
 }
 const selection=client.pickAttachments()
 assert.equal(pick().multiple,true)
 assert.match(pick().accept,/\.xlsx\b/)
 select(pick(),['first.txt','second.txt'])
 assert.deepEqual((await selection).accepted.map(file=>file.name),['first.txt','second.txt'])
 assert.equal(pick(),null)

 const cancelled=client.pickAttachments()
 pick().dispatchEvent(new dom.window.Event('cancel'))
 assert.deepEqual(await cancelled,{accepted:[],rejected:[]})

 const pending=client.pickAttachments(),oldInput=pick()
 client.dispose()
 assert.equal(pick(),null)
 assert.deepEqual(await pending,{accepted:[],rejected:[]})
 select(oldInput,['late.txt'])
 assert.deepEqual(await client.pickAttachments(),{accepted:[],rejected:[]})
 assert.equal(pick(),null)
 assert.deepEqual(uploads,['first.txt','second.txt'])
})

test('closing an editor invalidates text and original-file reads waiting for the parser',async()=>{
 const parsing=Promise.withResolvers()
 const client=createWebAttachments(()=>parsing.promise)
 const file=new File(['Quarterly figures'],'notes.txt')
 const path=client.getPathForFile(file)
 const text=client.readAttachment(path),original=client.getFileForPath(path)
 client.dispose()
 parsing.resolve({ok:true,kind:'text',text:'Quarterly figures'})
 assert.deepEqual(await text,{ok:false,error:'Attachment is no longer available.'})
 assert.equal(await original,null)
})

test('closing an editor during an image read discards the late bytes',async()=>{
 const started=Promise.withResolvers(),bytes=Promise.withResolvers()
 const client=createWebAttachments(async()=>{throw new Error('image must stay local')})
 const image=new File([Uint8Array.of(1,2,3)],'chart.png',{type:'image/png'})
 image.arrayBuffer=()=>{started.resolve();return bytes.promise}
 const {accepted}=await client.addFiles([image])
 const reading=client.readAttachmentImage(accepted[0].path)
 await started.promise
 client.dispose()
 bytes.resolve(Uint8Array.of(1,2,3).buffer)
 assert.deepEqual(await reading,{ok:false,error:'Attachment is no longer available.'})
})

test('an aborted parser makes a pending original-file lookup unavailable',async()=>{
 const client=createWebAttachments((_path,_method,_file,signal)=>new Promise((_resolve,reject)=>{
  signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
 }))
 const path=client.getPathForFile(new File(['x'],'table.csv'))
 const original=client.getFileForPath(path)
 client.dispose()
 assert.equal(await original,null)
})
