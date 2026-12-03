import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import JSZip from 'jszip'
import {readFile} from 'node:fs/promises'
import {createWebAttachments} from '../../src/editors/web-attachments.ts'
import {registerAssistantAttachmentRoutes} from '../../server/src/modules/providers/attachments.ts'

test('attachment parser is authenticated, bounded, and returns GenOffice extracted text',async t=>{
 const app=Fastify();t.after(()=>app.close())
 registerAssistantAttachmentRoutes(app,{sessions:{authenticate:async token=>assert.equal(token,'a'.repeat(43))},csrf:{originCheck(){},requireSession(request,token){assert.equal(token,'a'.repeat(43));assert.equal(request.headers['x-csrf-token'],'proof')}}})
 const headers={cookie:'__Host-dyoffice-session='+'a'.repeat(43),'x-csrf-token':'proof','content-type':'application/octet-stream'}
 const response=await app.inject({method:'POST',url:'/api/v1/ai/attachments/parse?name=notes.txt',headers,payload:'hello GenOffice'})
 assert.equal(response.statusCode,200)
 assert.deepEqual(response.json(),{ok:true,kind:'text',text:'hello GenOffice',totalChars:15,truncated:false})
 assert.equal((await app.inject({method:'POST',url:'/api/v1/ai/attachments/parse?name=bad.exe',headers,payload:'x'})).statusCode,400)
 assert.equal((await app.inject({method:'POST',url:'/api/v1/ai/attachments/parse?name=notes.txt',headers:{...headers,cookie:''},payload:'x'})).statusCode,401)
 const large=await app.inject({method:'POST',url:'/api/v1/ai/attachments/parse?name=large.txt',headers,payload:'x'.repeat(1_000_001)})
 assert.equal(large.statusCode,200);assert.equal(large.json().truncated,true);assert.equal(large.json().text.length,1_000_000)
})

test('assistant reads complete TXT and Word attachments at the preview limit and detects an omitted paragraph',async t=>{
 const app=Fastify();t.after(()=>app.close())
 registerAssistantAttachmentRoutes(app,{sessions:{async authenticate(){}},csrf:{originCheck(){},requireSession(){}}})
 const client=createWebAttachments(async(url,method,file)=>{
  const response=await app.inject({url,method,headers:{cookie:'__Host-dyoffice-session='+'a'.repeat(43),'content-type':'application/octet-stream'},payload:Buffer.from(await file.arrayBuffer())})
  assert.equal(response.statusCode,200)
  return response.json()
 })
 t.after(()=>client.dispose())
 const limit=1_000_000
 const text='字'.repeat(limit-2)+'尾页'
 async function docx(paragraphs){
  const zip=new JSZip()
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
   paragraphs.map(line=>'<w:p><w:r><w:t>'+line+'</w:t></w:r></w:p>').join('')+'</w:body></w:document>')
  return new File([await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'})],'notes.docx')
 }
 for(const file of [new File([text],'notes.txt'),await docx([text])]){
  const {accepted,rejected}=await client.addFiles([file])
  assert.deepEqual(rejected,[])
  assert.deepEqual(await client.readAttachment(accepted[0].path,limit-2),{ok:true,name:file.name,totalChars:limit,offset:limit-2,text:'尾页'})
 }
 const tail='跨页尾行'
 const utf16=Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(text+tail,'utf16le')])
 for(const file of [new File([utf16],'large.txt'),new File([text+tail],'large.csv')]){
  const {accepted,rejected}=await client.addFiles([file])
  assert.deepEqual(rejected,[])
  assert.deepEqual(await client.readAttachment(accepted[0].path,limit-2),{
   ok:true,name:file.name,totalChars:limit+tail.length,offset:limit-2,text:'尾页'+tail,
  })
  assert.equal(await client.getFileForPath(accepted[0].path),file)
 }
 const overflow=await client.addFiles([await docx([text.slice(1),'末'])])
 assert.equal(overflow.accepted.length,0)
 assert.match(overflow.rejected[0],/extracted text exceeds/)
})

test('Excel retains original workbook when a worksheet XML prefix omits cells from a short preview',async t=>{
 const app=Fastify();t.after(()=>app.close())
 registerAssistantAttachmentRoutes(app,{sessions:{async authenticate(){}},csrf:{originCheck(){},requireSession(){}}})
 const zip=await JSZip.loadAsync(await readFile(new URL('../fixtures/sheets/acceptance.xlsx',import.meta.url)))
 const part='xl/worksheets/sheet1.xml'
 const xml=await zip.file(part).async('string')
 zip.file(part,xml.replace('</sheetData>',' '.repeat(8_500_000)+'<row r="12345"><c r="A12345" t="inlineStr"><is><t>tail-marker</t></is></c></row></sheetData>'))
 const file=new File([await zip.generateAsync({type:'nodebuffer'})],'sparse.xlsx')
 const client=createWebAttachments(async(url,method,source)=>{
  const response=await app.inject({url,method,headers:{cookie:'__Host-dyoffice-session='+'a'.repeat(43),'content-type':'application/octet-stream'},payload:Buffer.from(await source.arrayBuffer())})
  assert.equal(response.statusCode,200)
  return response.json()
 },'xlsx')
 t.after(()=>client.dispose())
 const {accepted,rejected}=await client.addFiles([file])
 assert.deepEqual(rejected,[])
 const path=accepted[0].path
 const read=await client.readAttachment(path)
 assert.equal(read.truncated,true)
 const original=await JSZip.loadAsync(await (await client.getFileForPath(path)).arrayBuffer())
 assert.match(await original.file(part).async('string'),/tail-marker/)
})

test('assistant attachments read empty text files and source files offered by the desktop picker',async t=>{
 const app=Fastify();t.after(()=>app.close())
 registerAssistantAttachmentRoutes(app,{sessions:{async authenticate(){}},csrf:{originCheck(){},requireSession(){}}})
 const client=createWebAttachments(async(url,method,file)=>{
  const response=await app.inject({url,method,headers:{cookie:'__Host-dyoffice-session='+'a'.repeat(43),'content-type':'application/octet-stream'},payload:Buffer.from(await file.arrayBuffer())})
  assert.equal(response.statusCode,200)
  return response.json()
 })
 t.after(()=>client.dispose())
 for(const [name,text] of [['empty.md',''],['empty.ts',''],['settings.YAML','title: 季度报告'],['theme.css','body { color: teal; }']]){
  const {accepted,rejected}=await client.addFiles([new File([text],name)])
  assert.deepEqual(rejected,[])
  assert.deepEqual(await client.readAttachment(accepted[0].path),{ok:true,name,totalChars:text.length,offset:0,text})
 }
})
