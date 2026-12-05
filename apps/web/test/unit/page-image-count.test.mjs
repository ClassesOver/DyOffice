import test from 'node:test'
import assert from 'node:assert/strict'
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
  const directory={name:'Pictures',async getFileHandle(name){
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
