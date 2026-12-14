import {expect,test,vi} from 'vitest'
import {createEditorCloseLifecycle} from '../../src/editors/editor-close-lifecycle'
function fixture(){let dirty=false,blocked=false;const save=vi.fn(async()=>{dirty=false;return true}),release=vi.fn(async()=>{}),cleanup=vi.fn(),confirm=vi.fn(()=>true),notify=vi.fn();const lifecycle=createEditorCloseLifecycle({state:()=>({dirty,blocked}),save,release,cleanup,confirm,notify});return {lifecycle,save,release,cleanup,confirm,notify,dirty:()=>dirty=true,blocked:()=>blocked=true}}
test('dirty close cancellation preserves content and direct dispose cannot bypass it',async()=>{const f=fixture();f.dirty();f.confirm.mockReturnValue(false);expect(await f.lifecycle.canClose()).toBe(false);expect(await f.lifecycle.dispose()).toBe(false);expect(f.save).not.toHaveBeenCalled();expect(f.release).not.toHaveBeenCalled();expect(f.cleanup).not.toHaveBeenCalled()})
test('confirmed save must finish and become clean before releasing lease exactly once',async()=>{const f=fixture();f.dirty();expect(await f.lifecycle.canClose()).toBe(true);expect(f.save).toHaveBeenCalledOnce();await Promise.all([f.lifecycle.dispose(),f.lifecycle.dispose()]);expect(f.release).toHaveBeenCalledOnce();expect(f.cleanup).toHaveBeenCalledOnce()})
test('unknown or pending saves block close without replaying or releasing',async()=>{const f=fixture();f.blocked();expect(await f.lifecycle.canClose()).toBe(false);expect(await f.lifecycle.dispose()).toBe(false);expect(f.save).not.toHaveBeenCalled();expect(f.release).not.toHaveBeenCalled();expect(f.notify).toHaveBeenCalledOnce()})
test('failed save and edits after a close check cannot be discarded',async()=>{const f=fixture();f.dirty();f.save.mockResolvedValue(false);expect(await f.lifecycle.canClose()).toBe(false);expect(await f.lifecycle.dispose()).toBe(false);expect(f.cleanup).not.toHaveBeenCalled()})
test('failed release can be retried while keeping mounted state',async()=>{const f=fixture();f.release.mockRejectedValueOnce(Error('network'));expect(await f.lifecycle.dispose()).toBe(false);expect(f.cleanup).not.toHaveBeenCalled();expect(await f.lifecycle.dispose()).toBe(true);expect(f.cleanup).toHaveBeenCalledOnce()})
test('edits arriving after an approved close check are preserved',async()=>{const f=fixture();expect(await f.lifecycle.canClose()).toBe(true);f.dirty();expect(await f.lifecycle.dispose()).toBe(false);expect(f.release).not.toHaveBeenCalled();expect(f.cleanup).not.toHaveBeenCalled()})
test('simultaneous close checks share the same save and retain edits made during saving',async()=>{const f=fixture();f.dirty();let finish!:(ok:boolean)=>void;f.save.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));const first=f.lifecycle.canClose(),second=f.lifecycle.canClose();expect(f.save).toHaveBeenCalledOnce();finish(true);expect(await first).toBe(false);expect(await second).toBe(false);expect(f.release).not.toHaveBeenCalled()})
test('disposing keeps the editor inert until lease release and restores interaction on failure',async()=>{let finish!:(value:void)=>void;let blocked=false;const setClosing=vi.fn(),cleanup=vi.fn();const life=createEditorCloseLifecycle({state:()=>({dirty:false,blocked}),save:async()=>true,release:()=>new Promise(resolve=>{finish=resolve}),cleanup,confirm:()=>true,notify:()=>{},setClosing});const pending=life.dispose();expect(setClosing).toHaveBeenLastCalledWith(true);blocked=true;finish();expect(await pending).toBe(false);expect(cleanup).not.toHaveBeenCalled();expect(setClosing).toHaveBeenLastCalledWith(false)})

test('close waits for an in-flight save to settle before showing a prompt or pending warning',async()=>{
 const f=fixture()
 let finish!:()=>void
 let active=true
 let dirty=true
 const pending=new Promise<void>(resolve=>{finish=()=>{active=false;dirty=false;resolve()}})
 const waitForSave=vi.fn(()=>active?pending:undefined)
 const life=createEditorCloseLifecycle({state:()=>({dirty,blocked:active}),waitForSave,save:f.save,release:f.release,cleanup:f.cleanup,confirm:f.confirm,notify:f.notify})
 const closing=life.canClose()
 await Promise.resolve()
 expect(f.notify).not.toHaveBeenCalled()
 expect(f.confirm).not.toHaveBeenCalled()
 finish()
 expect(await closing).toBe(true)
 expect(waitForSave).toHaveBeenCalledTimes(2)
 expect(f.notify).not.toHaveBeenCalled()
})

function withAssistantFlush(flushAssistant:()=>Promise<boolean>) {
 const events:string[]=[]
 let released=false, disposed=false
 const lifecycle=createEditorCloseLifecycle({
  state:()=>({dirty:false,blocked:false}),save:async()=>true,confirm:()=>false,
  flushAssistant,
  notify:()=>events.push('notify'),
  release:async()=>{events.push('release');released=true},
  cleanup:()=>{events.push('cleanup');disposed=true},
  setClosing:value=>events.push(value?'disable':'enable'),
 })
 return {lifecycle,events,released:()=>released,disposed:()=>disposed}
}

test('an in-app close keeps its lease and editor until pending assistant replies are acknowledged',async()=>{
 let acknowledge!: (ok:boolean)=>void
 const ready=new Promise<boolean>(resolve=>acknowledge=resolve)
 const s=withAssistantFlush(()=>ready)
 const closing=s.lifecycle.dispose()
 try {
  await new Promise(resolve=>setImmediate(resolve))
  expect(s.released()).toBe(false)
  expect(s.disposed()).toBe(false)
 } finally { acknowledge(true) }
 expect(await closing).toBe(true)
 expect(s.events).toEqual(['disable','release','cleanup'])
})

test('without a save receipt the tab stays open and a subsequent close can retry',async()=>{
 let attempts=0
 const s=withAssistantFlush(async()=>++attempts>1)
 expect(await s.lifecycle.dispose()).toBe(false)
 expect(s.released()).toBe(false)
 expect(s.disposed()).toBe(false)
 expect(await s.lifecycle.dispose()).toBe(true)
 expect(s.released()).toBe(true)
 expect(s.disposed()).toBe(true)
})

test('only a deliberate close can accept a missing assistant receipt; idle disposal never prompts',async()=>{
 const confirmAssistantUnsaved=vi.fn()
 const release=vi.fn(async()=>{})
 const lifecycle=createEditorCloseLifecycle({
  state:()=>({dirty:false,blocked:false}),save:async()=>true,confirm:()=>false,notify:()=>{},
  flushAssistant:async()=>false,confirmAssistantUnsaved,release,cleanup:()=>{},
 })
 expect(await lifecycle.dispose()).toBe(false)
 expect(confirmAssistantUnsaved).not.toHaveBeenCalled()
 expect(release).not.toHaveBeenCalled()
 confirmAssistantUnsaved.mockReturnValueOnce(false).mockReturnValueOnce(true)
 expect(await lifecycle.dispose(true)).toBe(false)
 expect(release).not.toHaveBeenCalled()
 expect(await lifecycle.dispose(true)).toBe(true)
 expect(release).toHaveBeenCalledOnce()
})
