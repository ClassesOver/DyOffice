import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CommentsPane, useSlideCommentDraft } from '../src/renderer/components/CommentsPane'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('keeps a rejected comment draft and preserves new typing while a retry is pending', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  let finish!: (success: boolean) => void
  const onAdd = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
  function Editor({ page, epoch }: { page: number; epoch: number }) {
    const draft = useSlideCommentDraft(epoch, page, onAdd)
    return createElement(CommentsPane, {
      slideIndex: page, comments: [], draft, onDelete: () => {}, onCollapse: () => {},
    })
  }
  const show = (page: number, epoch = 0) => act(async () => root.render(createElement(Editor, { page, epoch })))
  try {
    await show(0)
    const input = container.querySelector('textarea')!
    const post = container.querySelector<HTMLButtonElement>('.btn-primary')!
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    type('First comment')
    act(() => post.click())
    expect(post.disabled).toBe(true)
    await act(async () => finish(false))
    expect(input.value).toBe('First comment')
    act(() => post.click())
    type('Another comment')
    await show(1)
    expect(input.value).toBe('')
    type('Other slide')
    expect(post.disabled).toBe(false)
    await act(async () => finish(true))
    expect(input.value).toBe('Other slide')
    await show(0)
    expect(input.value).toBe('Another comment')
    act(() => post.click())
    await act(async () => finish(true))
    expect(input.value).toBe('')
    await show(1, 1)
    expect(input.value).toBe('')
    expect(onAdd.mock.calls).toEqual([['First comment'], ['First comment'], ['Another comment']])
  } finally {
    act(() => root.unmount())
  }
})
