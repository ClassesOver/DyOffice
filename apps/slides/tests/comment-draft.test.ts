import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CommentsPane } from '../src/renderer/components/CommentsPane'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('keeps a rejected comment draft and preserves new typing while a retry is pending', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  let finish!: (success: boolean) => void
  const onAdd = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
  try {
    await act(async () => root.render(createElement(CommentsPane, {
      slideIndex: 0, comments: [], onAdd, onDelete: () => {}, onCollapse: () => {},
    })))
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
    await act(async () => finish(true))
    expect(input.value).toBe('Another comment')
    act(() => post.click())
    await act(async () => finish(true))
    expect(input.value).toBe('')
    expect(onAdd.mock.calls).toEqual([['First comment'], ['First comment'], ['Another comment']])
  } finally {
    act(() => root.unmount())
  }
})
