import test from 'node:test'
import assert from 'node:assert/strict'
import {createPdfExtraction} from '../../src/editors/pdf-extraction.ts'
for(const [language,suffix] of [['zh','-涂黑副本.pdf'],['en','-redacted.pdf']])test(`${language} redaction copies retain their name and upload after an unknown finish response`,async()=>{
 const stem='页'.repeat(83)
 const prepared={uploadId:'u',fileId:'copy',sha256:'a'.repeat(64),size:20},receipt={fileId:'copy',revision:'new',sha256:prepared.sha256,size:20},calls=[],opened=[];let finishes=0
 const client=createPdfExtraction({fileId:'original',name:stem+'.pdf',language,getRevision:()=> 'revision',onCreated:async r=>opened.push(r),request:async(path,method,body)=>{
  calls.push({path,method,body})
  if(path.endsWith('/lease')&&method==='POST')return {leaseEpoch:3}
  if(path.endsWith('/redacted-copy/uploads'))return prepared
  if(path.endsWith('/finish')){if(++finishes===1)throw Error('lost response');return {format:'pdf',file:receipt}}
  if(path.includes('/revisions/'))return receipt
 }})
 const selection={patterns:['email'],ids:['candidate']}
 await assert.rejects(client.redact(selection),/lost response/);assert.equal(client.hasPending(),true)
 assert.equal(await client.confirm(),true);assert.deepEqual(opened,[receipt])
 assert.equal(calls.filter(c=>c.path.endsWith('/redacted-copy/uploads')).length,1)
 assert.deepEqual(calls.find(c=>c.path.endsWith('/redacted-copy/uploads')).body,{baseRevision:'revision',editorId:calls.find(c=>c.path.endsWith('/lease')).body.editorId,leaseEpoch:3,...selection,name:'页'.repeat(Math.floor((255-Buffer.byteLength(suffix))/3))+suffix})
 assert.equal(calls.some(c=>c.path.endsWith('/commits')),false)
})
