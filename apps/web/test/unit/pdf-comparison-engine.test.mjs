import test from 'node:test'
import assert from 'node:assert/strict'
import {createPdfComparisonEngine} from '../../src/editors/pdf-comparison-engine.ts'

test('cancelled comparison does not cancel another reader of the same engine', async()=>{
 const first = new AbortController()
 const second = new AbortController()
 const pending = []
 const read = createPdfComparisonEngine(signal => new Promise((resolve,reject)=>{
   pending.push(resolve)
   signal?.addEventListener('abort',()=>reject(signal.reason),{once:true})
 }))
 const one = read(first.signal)
 const two = read(second.signal)
 const cancelled = assert.rejects(one,{name:'AbortError'})
 const unaffected = assert.doesNotReject(two)
 first.abort()
 for(const resolve of pending)resolve(new Blob(['engine']))
 await Promise.all([cancelled,unaffected])
 const engine=await two
 assert.equal(await engine.text(),'engine')
 assert.equal(await read(),engine)
})

test('a failed engine load can be retried; cancelled cached reads still reject',async()=>{
 let count=0
 const read=createPdfComparisonEngine(async()=>{
   if(++count===1)throw new Error('network')
   return new Blob(['loaded'])
 })
 await assert.rejects(read(),/network/)
 const loaded=await read()
 await assert.rejects(read(AbortSignal.abort()),{name:'AbortError'})
 assert.equal(await read(),loaded)
 assert.equal(count,2)
})
