import { Editor } from '@tiptap/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editorExtensions } from '../src/renderer/editor/extensions'
import {
  appendStreamedNodes,
  createDraftFileActions,
  exportHtml,
  exportMarkdown,
  exportPaginated,
  noteDocumentSwapped,
  printDoc,
  type FileActionContext,
} from '../src/renderer/file-actions'
import { cancelPhasedContent, PHASED_MIN_BLOCKS, setContentPhased } from '../src/renderer/phased-content'

let editor: Editor
let ctx: FileActionContext
const chunks: Array<() => void> = []
const desktop = {
  print: vi.fn(async () => ({ ok: true })),
  exportHtml: vi.fn(async (_name: string, _html: string) => ({ ok: true })),
  exportMarkdown: vi.fn(async (_name: string, _markdown: string) => ({ ok: true })),
}

function open(text: string, paragraphs: number, fileName = 'first.docx') {
  noteDocumentSwapped()
  ctx = { ...ctx, doc: { ...ctx.doc!, fileName } }
  const content = Array.from({ length: paragraphs }, (_, i) => ({
    type: 'docParagraph', content: [{ type: 'text', text: text + (i + 1) }],
  }))
  setContentPhased({
    setContent: doc => editor.commands.setContent(doc),
    appendNodes: nodes => appendStreamedNodes(editor, nodes),
    isDestroyed: () => editor.isDestroyed,
    resetHistory() {}, setLoading() {}, getDirty: () => false, setDirty() {},
  }, { type: 'doc', content }, chunk => chunks.push(chunk))
}

beforeEach(() => {
  // JSDOM has no pseudo-element styles. These paragraphs contain only editor text.
  const computed = window.getComputedStyle.bind(window)
  const noPseudo = document.createElement('span').style
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
    pseudo ? noPseudo : computed(element))
  editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions })
  ctx = {
    editor, doc: { parsed: { blocks: [] } },
    printAutoOpenedPreviewRef: { current: false }, pendingMixedExportRef: { current: false },
    setShowPagePreview: vi.fn(), setShowPrintDialog: vi.fn(), setStatus: vi.fn(),
  } as unknown as FileActionContext
  vi.stubGlobal('desktop', desktop)
  open('First paragraph ', PHASED_MIN_BLOCKS + 1)
})

afterEach(() => {
  cancelPhasedContent()
  chunks.length = 0
  editor.destroy()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function finishOpen() {
  while (chunks.length) chunks.shift()!()
}

it('does not open a print dialog on a replacement document after a canceled open', async () => {
  printDoc(ctx)
  open('Second paragraph ', PHASED_MIN_BLOCKS + 1)
  await Promise.resolve()
  finishOpen()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(ctx.setShowPrintDialog).not.toHaveBeenCalled()
  expect(ctx.setShowPagePreview).not.toHaveBeenCalled()
})

it('opens the print dialog once the original document finishes streaming', async () => {
  printDoc(ctx)
  expect(ctx.setShowPrintDialog).not.toHaveBeenCalled()
  finishOpen()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(ctx.setShowPrintDialog).toHaveBeenCalledExactlyOnceWith(true)
  expect(ctx.setShowPagePreview).toHaveBeenCalledExactlyOnceWith(true)
})

it('drops queued print and file actions when the tab closes before the last chunk', async () => {
  printDoc(ctx)
  const result = exportMarkdown(ctx)
  editor.destroy()
  finishOpen()
  expect(await result).toBe(false)
  expect(desktop.exportMarkdown).not.toHaveBeenCalled()
  expect(ctx.setShowPrintDialog).not.toHaveBeenCalled()
  expect(ctx.setStatus).not.toHaveBeenCalled()
})

it('does not print the replacement preview under the previous document name', async () => {
  const preview = document.createElement('div')
  preview.className = 'pagination-preview'
  preview.innerHTML = '<div class="pv-page"></div>'
  document.body.append(preview)
  try {
    const result = exportPaginated(ctx, undefined, { active: () => true })
    open('Second paragraph ', 1)
    finishOpen()
    expect(await result).toBe(false)
    expect(desktop.print).not.toHaveBeenCalled()
    expect(ctx.setStatus).not.toHaveBeenCalled()
  } finally {
    preview.remove()
  }
})

it('keeps the Web Save As request bound to the document selected before waiting', async () => {
  const actions = createDraftFileActions(editor, () => ctx)
  const canceled = actions.exportCopy('md', 'chosen.md', () => true)
  open('Second paragraph ', 1, 'second.docx')
  finishOpen()
  expect(await canceled).toBe(false)
  expect(desktop.exportMarkdown).not.toHaveBeenCalled()
  expect(await actions.exportCopy('md', 'second.md', () => true)).toBe(true)
  expect(desktop.exportMarkdown).toHaveBeenCalledWith('second.docx', expect.stringContaining('Second paragraph 1'), [], 'second.md')
})

it.each([
  ['HTML', exportHtml, desktop.exportHtml],
  ['Markdown', exportMarkdown, desktop.exportMarkdown],
] as const)('cancels a queued %s export on replacement and includes the tail on a normal open', async (_, run, write) => {
  const canceled = run(ctx)
  open('Second paragraph ', 1)
  finishOpen()
  expect(await canceled).toBe(false)
  expect(write).not.toHaveBeenCalled()
  expect(ctx.setStatus).not.toHaveBeenCalled()

  open('First paragraph ', PHASED_MIN_BLOCKS + 1)
  const complete = run(ctx)
  await Promise.resolve()
  expect(write).not.toHaveBeenCalled()
  finishOpen()
  expect(await complete).toBe(true)
  expect(write).toHaveBeenCalledOnce()
  expect(write.mock.calls[0]![0]).toBe('first.docx')
  expect(write.mock.calls[0]![1]).toContain('First paragraph ' + (PHASED_MIN_BLOCKS + 1))
})
