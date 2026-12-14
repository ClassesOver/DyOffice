import test from 'node:test'
import assert from 'node:assert/strict'
import {createSaveConfirmation} from '../../src/editors/save-confirmation.ts'

test('save confirmation runs only once while pending and notifies both UI transitions', async()=>{
  let finish
  const pending=new Promise(resolve=>{finish=resolve})
  const events=[]
  const state=createSaveConfirmation({
    isDisposed:()=>false,
    confirm:()=>{events.push('confirm');return pending},
    clearError:()=>events.push('clear'),
    showError:()=>events.push('error'),
    changed:()=>events.push(state.pending()),
  })
  const first=state.run()
  assert.equal(state.pending(),true)
  await state.run()
  assert.deepEqual(events,['clear',true,'confirm'])
  finish()
  await first
  assert.equal(state.pending(),false)
  assert.deepEqual(events,['clear',true,'confirm',false])
})

test('failure permits retry and disposal suppresses late UI updates', async()=>{
  let disposed=false, calls=0, errors=0, updates=0, rejectLate
  const late=new Promise((_,reject)=>{rejectLate=reject})
  const state=createSaveConfirmation({
    isDisposed:()=>disposed,
    confirm:async()=>{if(++calls===1)throw new Error('failed');await late},
    clearError:()=>{},
    showError:()=>{errors++},
    changed:()=>{updates++},
  })
  await state.run()
  assert.equal(errors,1)
  assert.equal(state.pending(),false)
  const retry=state.run()
  disposed=true
  rejectLate(new Error('closed'))
  await retry
  await state.run()
  assert.equal(calls,2)
  assert.equal(errors,1)
  assert.equal(updates,3)
  assert.equal(state.pending(),false)
})
