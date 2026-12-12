import { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { appendStreamedNodes } from '../src/renderer/file-actions'
import { cancelPhasedContent, PHASE1_BLOCKS, PHASED_MIN_BLOCKS, setContentPhased } from '../src/renderer/phased-content'
import { readWordCountStats } from '../src/renderer/word-count'

let editor: Editor

afterEach(() => {
  cancelPhasedContent()
  editor?.destroy()
})

function openReport() {
  editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions })
  const chunks: Array<() => void> = []
  const content = Array.from({ length: PHASED_MIN_BLOCKS + 1 }, (_, i) => ({
    type: 'docParagraph', content: [{ type: 'text', text: i === PHASED_MIN_BLOCKS ? '末页' : 'Report' }],
  }))
  setContentPhased({
    setContent: doc => editor.commands.setContent(doc),
    appendNodes: nodes => appendStreamedNodes(editor, nodes),
    isDestroyed: () => editor.isDestroyed,
    resetHistory() {}, setLoading() {}, getDirty: () => false, setDirty() {},
  }, { type: 'doc', content }, chunk => chunks.push(chunk))
  return () => { while (chunks.length) chunks.shift()!() }
}

it('reports the final paragraphs, words and page layout when Word Count opens during streaming', async () => {
  const finish = openReport()
  const layout = vi.fn(() => ({ pages: editor.state.doc.childCount > PHASED_MIN_BLOCKS ? 4 : 1, zoom: 100 }))
  expect(editor.state.doc.childCount).toBe(PHASE1_BLOCKS)
  const pending = readWordCountStats(editor, layout)
  expect(layout).not.toHaveBeenCalled()
  finish()
  expect(await pending).toMatchObject({
    pages: 4,
    paragraphs: PHASED_MIN_BLOCKS + 1,
    lines: PHASED_MIN_BLOCKS + 1,
    nonAsianWords: PHASED_MIN_BLOCKS,
    asianChars: 2,
    words: PHASED_MIN_BLOCKS + 2,
  })
  expect(layout).toHaveBeenCalledExactlyOnceWith(true)
})

it('does not show a queued count for a replacement document in the same editor', async () => {
  const finish = openReport()
  const layout = vi.fn(() => ({ pages: 1, zoom: 100 }))
  const pending = readWordCountStats(editor, layout)
  cancelPhasedContent()
  editor.commands.setContent({ type: 'doc', content: [{ type: 'docParagraph' }] })
  finish()
  expect(await pending).toBeNull()
  expect(layout).not.toHaveBeenCalled()
})

it('does not read layout from an editor closed before the final chunk', async () => {
  const finish = openReport()
  const layout = vi.fn(() => ({ pages: 1, zoom: 100 }))
  const pending = readWordCountStats(editor, layout)
  editor.destroy()
  finish()
  expect(await pending).toBeNull()
  expect(layout).not.toHaveBeenCalled()
})
