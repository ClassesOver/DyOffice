import {expect,test,vi} from 'vitest'
import {createEditorCloseLifecycle,editorCloseDialogs} from '../../src/editors/editor-close-lifecycle'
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

test('close prompts identify the current tab and use its workspace language',()=>{
 const frame=document.createElement('iframe')
 document.body.append(frame)
 try{
  const stage=frame.contentWindow!
  const confirm=vi.spyOn(stage,'confirm').mockReturnValue(false)
  const alert=vi.spyOn(stage,'alert').mockImplementation(()=>{})
  const zh=editorCloseDialogs(stage,'zh',()=>'报告.pdf')
  expect(zh.confirm()).toBe(false)
  expect(confirm).toHaveBeenLastCalledWith('“报告.pdf”有未保存修改。保存并关闭？取消将保留此标签页。')
  frame.title='季度报告.pdf'
  zh.notify()
  expect(alert).toHaveBeenLastCalledWith('“季度报告.pdf”中的操作仍在进行或结果待确认，请先核对后再关闭。')
  const en=editorCloseDialogs(stage,'en',()=>'report.pdf')
  frame.title='Quarterly report.pdf'
  en.confirm()
  expect(confirm).toHaveBeenLastCalledWith('Save changes to “Quarterly report.pdf” before closing? Cancel to keep this tab open.')
  en.notify()
  expect(alert).toHaveBeenLastCalledWith('An operation in “Quarterly report.pdf” is in progress or awaiting confirmation. Check its status before closing.')
 }finally{frame.remove()}
})
