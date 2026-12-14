import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { SCAN_THRESHOLD } from '../src/renderer/editor/find'
import { FindPanel } from '../src/renderer/components/FindPanel'
import type { PageLayout } from '../src/renderer/editor/goto'
import { appendStreamedNodes } from '../src/renderer/file-actions'
import { cancelPhasedContent, PHASED_MIN_BLOCKS, setContentPhased } from '../src/renderer/phased-content'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root, host: HTMLDivElement, editor: Editor
const close = vi.fn()
const globalKey = vi.fn()
const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
beforeAll(() => Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value() {} }))
afterAll(() => {
  if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollDescriptor)
  else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView
})
beforeEach(() => {
  globalKey.mockReset(); window.addEventListener('keydown', globalKey)
  close.mockReset()
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0))
  // JSDOM has no scrolling/layout implementation; preserve real editor transactions.
  editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions,
    content: { type: 'doc', content: [
      { type: 'docHeading', attrs: { level: 1, bookmarks: ['first'] }, content: [{ type: 'text', text: 'needle first' }] },
      { type: 'docHeading', attrs: { level: 1, bookmarks: ['second'] }, content: [{ type: 'text', text: 'needle second' }] },
    ] } })
  editor.commands.setTextSelection(1)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(() => { window.removeEventListener('keydown', globalKey); act(() => root.unmount()); host.remove(); editor.destroy(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
function change(input: HTMLInputElement | HTMLSelectElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event(input instanceof HTMLInputElement ? 'input' : 'change', { bubbles: true }))
  })
}
function composition(input: HTMLElement, type: string) {
  act(() => { input.dispatchEvent(new CompositionEvent(type, { bubbles: true })) })
}

function streamParagraphs(text: (index: number) => string) {
  const chunks: Array<() => void> = []
  const content = Array.from({ length: PHASED_MIN_BLOCKS + 1 }, (_, i) => ({
    type: 'docParagraph', content: [{ type: 'text', text: text(i) }],
  }))
  setContentPhased({
    setContent: doc => editor.chain().setMeta('addToHistory', false).setContent(doc).run(),
    appendNodes: nodes => appendStreamedNodes(editor, nodes),
    isDestroyed: () => editor.isDestroyed,
    resetHistory() {}, setLoading() {}, getDirty: () => false, setDirty() {},
  }, { type: 'doc', content }, chunk => chunks.push(chunk))
  editor.commands.setTextSelection(1)
  return () => act(async () => { while (chunks.length) chunks.shift()!() })
}

function openStreamingGoTo() {
  const finish = streamParagraphs(i => 'Paragraph ' + (i + 1))
  // Each page holds 32 paragraphs. The initial 64 blocks stop before page 3.
  const layout = vi.fn(() => {
    const blocks = Array.from(editor.view.dom.children, (el, top) => ({ el, top, height: 1 }))
    const slices = Array.from({ length: Math.ceil(blocks.length / 32) }, (_, index) => ({
      start: index * 32, end: (index + 1) * 32,
    }))
    return { blocks, slices } as unknown as PageLayout
  })
  act(() => root.render(createElement(FindPanel, { editor, onClose: close, focusGoToNonce: 1, layout })))
  const input = host.querySelector<HTMLInputElement>('.find-goto-input')!
  const press = (key: string) => act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  change(input, '3')
  press('Enter')
  return { input, layout, press, finish }
}

it('resolves only the latest Go To after the streamed pages have arrived', async () => {
  try {
    const { layout, press, finish } = openStreamingGoTo()
    expect(editor.state.selection.from).toBe(1)
    press('Enter')
    await finish()
    expect(editor.state.doc.childCount).toBe(PHASED_MIN_BLOCKS + 1)
    expect(layout).toHaveBeenCalledTimes(1)
    expect(editor.state.selection.$from.parent.textContent).toBe('Paragraph 65')
  } finally { cancelPhasedContent() }
})

it.each(['input', 'target', 'close', 'document'] as const)('discards pending Go To on %s change', async reason => {
  try {
    const { input, layout, press, finish } = openStreamingGoTo()
    if (reason === 'input') change(input, '1')
    if (reason === 'target') change(host.querySelector<HTMLSelectElement>('.find-select')!, 'section')
    if (reason === 'close') press('Escape')
    if (reason === 'document') cancelPhasedContent()
    await finish()
    expect(layout).not.toHaveBeenCalled()
    expect(editor.state.selection.from).toBe(1)
  } finally { cancelPhasedContent() }
})

function openStreamingReplace() {
  vi.useFakeTimers()
  const finish = streamParagraphs(i => i === 0 ? 'needle first' : i === PHASED_MIN_BLOCKS ? 'needle last' : 'body')
  act(() => root.render(createElement(FindPanel, { editor, onClose: close, focusReplaceNonce: 1 })))
  const [search, replacement] = host.querySelectorAll<HTMLInputElement>('.find-input')
  change(search, 'needle')
  change(replacement, 'new')
  return { search, replacement, finish }
}

it('keeps Replace All from editing just the first streamed chunk and undoes both ends together', async () => {
  try {
    const { finish } = openStreamingReplace()
    act(() => { vi.advanceTimersByTime(170) })
    const replaceAll = host.querySelectorAll<HTMLButtonElement>('.find-action')[1]
    const count = () => host.querySelector('.find-count')?.textContent
    act(() => replaceAll.click())
    expect(editor.state.doc.firstChild?.textContent).toBe('needle first')
    expect(replaceAll.disabled).toBe(true)
    expect(count()).toBe('…')
    await finish()
    expect(count()).toBe('1/2')
    expect(replaceAll.disabled).toBe(false)
    const before = editor.state.doc
    act(() => replaceAll.click())
    expect(editor.state.doc.firstChild?.textContent).toBe('new first')
    expect(editor.state.doc.lastChild?.textContent).toBe('new last')
    act(() => { editor.commands.undo() })
    expect(editor.state.doc.eq(before)).toBe(true)
  } finally { cancelPhasedContent() }
})

it('honors Enter in Replace when the only hit has not streamed in yet', async () => {
  try {
    const { search, replacement, finish } = openStreamingReplace()
    change(search, 'last')
    act(() => replacement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await finish()
    expect(editor.state.doc.firstChild?.textContent).toBe('needle first')
    expect(editor.state.doc.lastChild?.textContent).toBe('needle new')
  } finally { cancelPhasedContent() }
})

it.each(['query', 'replacement', 'tab', 'close', 'cancel', 'edit', 'options'] as const)('drops a queued Replace on %s change', async reason => {
  try {
    const { search, replacement, finish } = openStreamingReplace()
    act(() => replacement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    if (reason === 'query') change(search, 'body')
    if (reason === 'replacement') change(replacement, 'another')
    if (reason === 'tab') act(() => host.querySelector<HTMLButtonElement>('.find-tab')!.click())
    if (reason === 'close') act(() => replacement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    if (reason === 'cancel') cancelPhasedContent()
    if (reason === 'edit') act(() => { editor.commands.insertContentAt(8, 'edited ') })
    if (reason === 'options') act(() => host.querySelector<HTMLButtonElement>('.find-opt')!.click())
    await finish()
    await act(async () => { await vi.advanceTimersByTimeAsync(170) })
    expect(editor.state.doc.firstChild?.textContent).toBe(reason === 'edit' ? 'needle edited first' : 'needle first')
    if (reason !== 'cancel') expect(editor.state.doc.lastChild?.textContent).toBe('needle last')
  } finally { cancelPhasedContent() }
})

it('honors Next on a time-sliced rescan after an edit without skipping the first hit of a new query', async () => {
  const threshold = SCAN_THRESHOLD.nodeSize
  SCAN_THRESHOLD.nodeSize = 0
  try {
    act(() => root.render(createElement(FindPanel, { editor, onClose: close })))
    const search = host.querySelector<HTMLInputElement>('.find-input')!
    const next = () => act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    change(search, 'needle')
    await next()
    expect(host.querySelector('.find-count')?.textContent).toBe('1/2')
    act(() => { editor.commands.insertContent('prefix ') })
    await next()
    expect(host.querySelector('.find-count')?.textContent).toBe('2/2')
  } finally { SCAN_THRESHOLD.nodeSize = threshold }
})

for (const kind of ['find', 'replace', 'goto-number', 'goto-bookmark'] as const) {
  it.each(['native', 'legacy', 'active', 'just-ended'] as const)(`${kind} ignores IME confirmation (%s), then accepts Enter`, async signal => {
    act(() => root.render(createElement(FindPanel, { editor, onClose: close,
      focusReplaceNonce: kind === 'replace' ? 1 : undefined,
      focusGoToNonce: kind.startsWith('goto') ? 1 : undefined })))
    let input: HTMLInputElement | HTMLSelectElement
    if (kind.startsWith('goto')) {
      change(host.querySelector<HTMLSelectElement>('.find-select')!, kind === 'goto-bookmark' ? 'bookmark' : 'heading')
      input = host.querySelector<HTMLInputElement | HTMLSelectElement>('.find-goto-input')!
      change(input, kind === 'goto-bookmark' ? 'second' : '2')
    } else {
      change(host.querySelector<HTMLInputElement>('.find-input')!, 'needle')
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
      expect(host.querySelector('.find-count')?.textContent).toBe('1/2')
      input = host.querySelectorAll<HTMLInputElement>('.find-input')[kind === 'replace' ? 1 : 0]!
      if (kind === 'replace') change(input, 'replacement')
    }
    const before = editor.getJSON(), selection = editor.state.selection.toJSON(), draft = input.value
    const enter = (init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
      act(() => { input.dispatchEvent(event) }); return event
    }
    if (signal === 'active' || signal === 'just-ended') composition(input, 'compositionstart')
    if (signal === 'just-ended') composition(input, 'compositionend')
    const event = enter(signal === 'native' ? { isComposing: true } : signal === 'legacy' ? { keyCode: 229 } : {})
    expect(editor.getJSON()).toEqual(before); expect(editor.state.selection.toJSON()).toEqual(selection)
    if (kind === 'find') expect(host.querySelector('.find-count')?.textContent).toBe('1/2')
    expect(input.value).toBe(draft); expect(close).not.toHaveBeenCalled(); expect(event.defaultPrevented).toBe(false)
    if (signal === 'active') composition(input, 'compositionend')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    enter()
    if (kind === 'replace') expect(editor.getText()).toBe('replacement first\n\nneedle second')
    else if (kind === 'find') expect(host.querySelector('.find-count')?.textContent).toBe('2/2')
    else expect(editor.state.selection.toJSON()).not.toEqual(selection)
  })
}

it('switching away during replacement composition does not disable the reopened field', async () => {
  act(() => root.render(createElement(FindPanel, { editor, onClose: close, focusReplaceNonce: 1 })))
  change(host.querySelector<HTMLInputElement>('.find-input')!, 'needle')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
  const previous = host.querySelectorAll<HTMLInputElement>('.find-input')[1]!
  composition(previous, 'compositionstart')
  const tabs = host.querySelectorAll<HTMLButtonElement>('.find-tab')
  act(() => tabs[2]!.click()); expect(previous.isConnected).toBe(false)
  act(() => tabs[1]!.click())
  const replacement = host.querySelectorAll<HTMLInputElement>('.find-input')[1]!
  change(replacement, 'replacement')
  act(() => replacement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(editor.getText()).toBe('replacement first\n\nneedle second')
})

it('composition in the find field does not block deliberate replacement in its sibling', async () => {
  act(() => root.render(createElement(FindPanel, { editor, onClose: close, focusReplaceNonce: 1 })))
  const search = host.querySelector<HTMLInputElement>('.find-input')!
  change(search, 'needle')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
  composition(search, 'compositionstart')
  const replacement = host.querySelectorAll<HTMLInputElement>('.find-input')[1]!
  change(replacement, 'replacement')
  act(() => replacement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(editor.getText()).toBe('replacement first\n\nneedle second')
})

it('ordinary Shift+Enter still navigates search results backwards', async () => {
  act(() => editor.commands.setContent({ type: 'doc', content: [
    { type: 'docParagraph', content: [{ type: 'text', text: 'needle needle needle' }] },
  ] }))
  act(() => root.render(createElement(FindPanel, { editor, onClose: close })))
  const input = host.querySelector<HTMLInputElement>('.find-input')!
  change(input, 'needle')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
  expect(host.querySelector('.find-count')?.textContent).toBe('1/3')
  act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })))
  expect(host.querySelector('.find-count')?.textContent).toBe('3/3')
  act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  expect(host.querySelector('.find-count')?.textContent).toBe('1/3')
})

for (const field of ['find', 'replace', 'goto-number', 'goto-bookmark'] as const) {
  it.each(['native', 'legacy', 'active', 'just-ended'] as const)(`${field} keeps its panel on IME Escape (%s)`, async signal => {
    act(() => root.render(createElement(FindPanel, { editor, onClose: close,
      focusReplaceNonce: field === 'replace' ? 1 : undefined,
      focusGoToNonce: field.startsWith('goto') ? 1 : undefined })))
    if (field === 'goto-bookmark') change(host.querySelector<HTMLSelectElement>('.find-select')!, 'bookmark')
    const input = field.startsWith('goto') ? host.querySelector<HTMLElement>('.find-goto-input')!
      : host.querySelectorAll<HTMLInputElement>('.find-input')[field === 'replace' ? 1 : 0]!
    input.focus()
    if (signal === 'active' || signal === 'just-ended') composition(input, 'compositionstart')
    if (signal === 'just-ended') composition(input, 'compositionend')
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true,
      ...(signal === 'native' ? { isComposing: true } : signal === 'legacy' ? { keyCode: 229 } : {}) })
    act(() => { input.dispatchEvent(event) })
    expect(close).not.toHaveBeenCalled(); expect(event.defaultPrevented).toBe(false); expect(globalKey).not.toHaveBeenCalled()
    if (signal === 'active') composition(input, 'compositionend')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(close).toHaveBeenCalledOnce()
  })
}
