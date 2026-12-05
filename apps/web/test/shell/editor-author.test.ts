import {expect, test, vi} from 'vitest'
import {createDocsBridge} from '../../src/editors/docs-bridge'
import {createSheetsBridge} from '../../src/editors/sheets-bridge'
import {publishBrowserAuthor} from '../../src/editors/browser-editor-author'
import {ThreadStore} from '../../../sheets/src/renderer/threaded-comments'

test('an open spreadsheet signs replies with the updated author while preserving the original thread author', async () => {
  const prefs = {theme:'light', language:'en', authorName:'Alice'} as const
  const docs = createDocsBridge({getState:()=>({name:'report.docx'})} as never,'word',prefs,()=>{})
  const sheets = createSheetsBridge({} as never,'sheet',prefs)
  document.documentElement.dataset.webAccountName = 'Account reviewer'
  const store = new ThreadStore()
  store.setAuthor(await sheets.api.getUserDisplayName())
  const stopSheets = sheets.api.onUserDisplayNameChanged(name => store.setAuthor(name))
  const changed = vi.fn()
  const stopDocs = docs.api.onAuthorNameChanged(changed)
  try {
    store.add('tab',0,0,'Initial review')
    publishBrowserAuthor(document.documentElement,{authorName:'张三'})
    await Promise.resolve()
    store.reply('tab',0,0,'回复')
    const thread = store.get('tab',0,0)!
    expect(thread.author).toBe('Alice')
    expect(thread.replies[0]!.author).toBe('张三')
    expect(thread.replies[0]!.personId).not.toBe(thread.personId)
    expect(await docs.api.getAuthorName()).toBe('张三')
    expect(changed).toHaveBeenCalledWith('张三')
    publishBrowserAuthor(document.documentElement,{authorName:''})
    await Promise.resolve()
    expect(await sheets.api.getUserDisplayName()).toBe('Account reviewer')
    expect(store.add('tab',1,0,'No configured name').author).toBe('Account reviewer')
    expect(changed).toHaveBeenLastCalledWith('Account reviewer')
    stopDocs()
    publishBrowserAuthor(document.documentElement,{authorName:'Later'})
    await Promise.resolve()
    expect(changed).toHaveBeenCalledTimes(2)
  } finally {
    stopSheets()
    stopDocs()
    delete document.documentElement.dataset.webAccountName
    delete document.documentElement.dataset.webAuthorName
  }
})
