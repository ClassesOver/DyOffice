import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as names from '../../src/editors/browser-download.ts'
test('export stem keeps whole code points and preserves the separate budgets',()=>{
 const value='预算🐈'.repeat(100)
 for (const budget of [245,251]){
  const stem=names.browserExportStem(value,'document',budget)
  assert.ok(Buffer.byteLength(stem)<=budget)
  const points=Array.from(value)
  assert.equal(stem,points.slice(0,[...stem].length).join(''))
  assert.ok(Buffer.byteLength(stem+points[[...stem].length])>budget)
 }
 assert.equal(names.browserExportStem(' /x\u202e/ ', 'document',245),'_x__')
 assert.equal(names.browserExportStem('.   ','document',245),'document')
 assert.equal(names.browserExportStem('a'.repeat(179)+'🐈','document',245),'a'.repeat(179)+'_')
})
