import test from 'node:test'
import assert from 'node:assert/strict'
import {stat} from 'node:fs/promises'
import {fileFixture,docxBytes,importFile} from '../helpers/files.mjs'
test('fixture storage and worker database remain alive through app-first cleanup',async t=>{
 const f=await fileFixture(t,{worker:true,buildApp:false})
 const original=await docxBytes()
 const saved=(await importFile(f,f.alice.token,original,'fixture-lifecycle.docx')).file
 f.cleanup.unshift(async()=>{
  await assert.doesNotReject(stat(f.directory),'object directory must survive until app cleanup')
  assert.equal((await f.workerPool.query('SELECT 1 AS ready')).rows[0].ready,1)
  assert.deepEqual(await f.files.readFile(f.alice.token,saved.fileId,saved.revision),original)
 })
 t.after(async()=>await assert.rejects(stat(f.directory),{code:'ENOENT'}))
})
