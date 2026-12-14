import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import {downloadMailMerge} from '../../src/editors/docs-mail-merge.ts'

async function documentBytes(text) {
 const zip = new JSZip()
 zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
 zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
 zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'+text+'</w:t></w:r></w:p></w:body></w:document>')
 return zip.generateAsync({type:'arraybuffer'})
}

test('mail merge ZIP preserves both documents when recipient names differ only in Unicode composition',async t=>{
 const one=await documentBytes('First recipient'),two=await documentBytes('Second recipient')
 let archive
 t.mock.method(URL,'createObjectURL',blob=>{archive=blob;return 'blob:merge-test'})
 t.mock.method(URL,'revokeObjectURL',()=>{})
 const original=Object.getOwnPropertyDescriptor(globalThis,'document')
 t.after(()=>original?Object.defineProperty(globalThis,'document',original):delete globalThis.document)
 globalThis.document={createElement:()=>({click(){},remove(){}}),body:{append(){}}}

 const result=await downloadMailMerge({mode:'perRecord',files:[
  {name:'Café.docx',data:one},{name:'Cafe\u0301.docx',data:two},
 ]},'Template.docx',new AbortController().signal)
 assert.deepEqual(result,{ok:true,path:'Template-merged.zip',count:2})
 const zip=await JSZip.loadAsync(await archive.arrayBuffer())
 const names=Object.keys(zip.files)
 assert.deepEqual(names.map(name=>name.normalize('NFC')),['Café.docx','Café-2.docx'])
 assert.deepEqual(await zip.file(names[0]).async('arraybuffer'),one)
 assert.deepEqual(await zip.file(names[1]).async('arraybuffer'),two)
})
