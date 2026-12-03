import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const agentHarness = vi.hoisted(() => ({
  events: null as null | {
    onToolExecuted?: (event: {
      call: { id: string; name: string; input: unknown }
      execution: { summary: string; output?: string; isError?: boolean; mutated?: boolean }
    }) => void
    onDone?: (result: { text: string; cancelled: boolean; turnLimit: boolean }) => void
  },
  run: vi.fn(),
  cancel: vi.fn(),
  reset: vi.fn(),
  restore: vi.fn(),
  resumeHarness: vi.fn(),
}))

vi.mock('@genoffice/agent-core', async () => {
  const actual =
    await vi.importActual<typeof import('@genoffice/agent-core')>('@genoffice/agent-core')
  return {
    ...actual,
    AgentLoop: class MockAgentLoop {
      busy = false
      messages = []

      constructor(options: { events?: typeof agentHarness.events }) {
        agentHarness.events = options.events ?? null
      }

      run(...args: unknown[]) {
        agentHarness.run(...args)
      }

      cancel() {
        agentHarness.cancel()
      }

      reset() {
        agentHarness.reset()
      }

      restore(...args: unknown[]) {
        agentHarness.restore(...args)
      }

      resumeHarness(...args: unknown[]) {
        return agentHarness.resumeHarness(...args)
      }
    },
  }
})

// react-konva's node entry requires the native 'canvas' package; these tests do not draw.
vi.mock('react-konva', () => {
  const stub = () => null
  return {
    Stage: stub,
    Layer: stub,
    Rect: stub,
    Group: stub,
    Transformer: stub,
    Line: stub,
    Arrow: stub,
    Text: stub,
    Ellipse: stub,
    Image: stub,
    Path: stub,
    Circle: stub,
    Arc: stub,
  }
})

import { t } from '../src/renderer/i18n/locale'
import { AiPanel } from '../src/renderer/ai/AiPanel'
import { AI_PROVIDERS, type AiSettings, type AttachmentMeta } from '../src/shared/ipc'

const settings: AiSettings = {
  provider: 'anthropic',
  providers: Object.fromEntries(
    AI_PROVIDERS.map((provider) => [provider.id, { apiKey: '', model: provider.defaultModel }]),
  ) as AiSettings['providers'],
}

const mountedRoots: Array<{ root: Root; container: HTMLElement }> = []

function mount(element: React.ReactElement): { root: Root; container: HTMLElement } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(element))
  mountedRoots.push({ root, container })
  return { root, container }
}

function panelProps(overrides: Record<string, unknown> = {}) {
  return {
    slides: [],
    current: 0,
    selectedIds: [],
    images: new Map<string, HTMLImageElement>(),
    applySlide: () => {},
    applyDeck: () => {},
    fitWidthPx: 960,
    settings,
    open: true,
    onExpand: () => {},
    onCollapse: () => {},
    ...overrides,
  }
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function installSlidesApi(): void {
  Object.defineProperty(window, 'slidesApi', {
    configurable: true,
    value: {
      aiGskStatus: vi.fn(async () => ({ loggedIn: true })),
      beginHistoryBatch: vi.fn(async () => false),
      endHistoryBatch: vi.fn(async () => null),
      aiLogRunFailure: vi.fn(async () => undefined),
    },
  })
}

beforeAll(() => {
  Element.prototype.scrollTo ??= () => {}
})

beforeEach(() => {
  agentHarness.events = null
  agentHarness.run.mockReset()
  agentHarness.cancel.mockReset()
  agentHarness.reset.mockReset()
  agentHarness.restore.mockReset()
  agentHarness.resumeHarness.mockReset()
  installSlidesApi()
  Object.defineProperty(window, 'projectApi', { configurable: true, value: undefined })
  Object.defineProperty(window, 'desktop', {
    configurable: true,
    value: { readAttachmentImage: vi.fn(async () => ({ ok: false })) },
  })
})

afterEach(() => {
  for (const { root, container } of mountedRoots.splice(0)) {
    act(() => root.unmount())
    container.remove()
  }
  vi.restoreAllMocks()
})

describe('AiPanel agent run lifecycle (slides)', () => {
  it('reattaches the saved turn once when the deck becomes ready and leaves the composer alone', async () => {
    let revision: string | undefined
    const listeners = new Set<() => void>()
    const checkpoint = { chatTurnId: 'persisted-turn' }
    const result = { name: 'delegate_agent_task', output: '42' }
    const chat = { turnId: 'persisted-turn' }
    const continuation = {
      revision: () => revision,
      hasModel: (id: string) => id === 'original-model',
      coding: {
        snapshot: () => [
          { id: 'removed-1', continuationModelId: 'retired-model' },
          { id: 'removed-2', continuationModelId: 'retired-model' },
          { id: 'expired', continuationModelId: 'original-model' },
          { id: 'completed-task', continuationModelId: 'original-model' },
        ],
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        resume: vi.fn(async (id: string) => {
          if (id === 'expired') throw Error('Harness continuation unavailable')
          return { revision, modelId: 'original-model', checkpoint, result }
        }),
      },
      fileChat: { resume: vi.fn(async () => chat) },
    }
    agentHarness.resumeHarness.mockImplementation(() => {
      agentHarness.events?.onDone?.({ text: 'Recovered answer', cancelled: false, turnLimit: false })
      return true
    })
    const props = (current: number) => panelProps({ current, assistantContinuation: continuation })
    const { root, container } = mount(createElement(AiPanel, props(0)))
    const composer = container.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'keep this draft')
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushEffects()
    expect(continuation.coding.resume).not.toHaveBeenCalled()
    revision = 'saved-revision'
    await act(async () => root.render(createElement(AiPanel, props(1))))
    expect(agentHarness.resumeHarness).toHaveBeenCalledExactlyOnceWith(checkpoint, result, { chat, modelId: 'original-model', canContinue: expect.any(Function) })
    await act(async () => listeners.forEach(listener => listener()))
    expect(continuation.coding.resume.mock.calls.map(([id]) => id)).toEqual(['expired', 'completed-task'])
    expect(continuation.fileChat.resume).toHaveBeenCalledWith('persisted-turn', expect.any(Object))
    expect(agentHarness.run).not.toHaveBeenCalled()
    expect(composer.value).toBe('keep this draft')
    expect(container.querySelector('.ai-msg-user')).toBeNull()
  })

  it('abandons pending recovery and unlocks the next chat before the old recovery settles', async () => {
    let finishRecovery!: () => void
    const resume = vi.fn((_id: string, _signal: AbortSignal) => new Promise<void>(resolve => { finishRecovery = resolve }))
    const continuation = {
      revision: () => 'revision',
      hasModel: () => true,
      coding: {
        snapshot: () => [{ id: 'older', continuationModelId: 'model' }, { id: 'other', continuationModelId: 'model' }],
        subscribe: () => () => {},
        resume,
      },
      fileChat: { resume: vi.fn() },
    }
    const fileHistory = { hasMessages: () => true, subscribe: () => () => {}, reset: vi.fn() }
    const workspace = { fileHistory, panel: null, isOffice: () => true }
    const control = { register: () => () => {}, resetConversation: vi.fn(), beginRun: () => 'next' }
    const props = panelProps({ assistantWorkspace: workspace, assistantContinuation: continuation, assistantControl: control })
    const { root, container } = mount(createElement(AiPanel, props))
    await flushEffects()
    expect(resume).toHaveBeenCalledTimes(1)
    const reset = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiNewChat')}"]`)
    expect(reset).not.toBeNull()
    act(() => reset!.click())
    expect(resume.mock.calls[0]![1].aborted).toBe(true)
    expect(control.resetConversation).toHaveBeenCalledOnce()
    expect(fileHistory.reset).toHaveBeenCalledOnce()
    act(() => root.render(createElement(AiPanel, { ...props, preset: { nonce: 1, text: 'Fresh task', autoRun: true } })))
    await flushEffects()
    expect(agentHarness.run).toHaveBeenCalledExactlyOnceWith('Fresh task', [], undefined, { text: 'Fresh task', attachments: [] })
    await act(async () => finishRecovery())
    expect(continuation.fileChat.resume).not.toHaveBeenCalled()
    expect(resume).toHaveBeenCalledTimes(1)
    expect(container.querySelector(`button[aria-label="${t('aiStop')}"]`)).not.toBeNull()
  })

  it('restores the Web composer and shows a retryable error when preparation fails', async () => {
    vi.mocked(window.slidesApi.beginHistoryBatch).mockRejectedValueOnce(new Error('Batch unavailable'))
    const { container } = mount(createElement(AiPanel, panelProps({ transport: {} })))
    const composer = container.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Review slide one')
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const send = () => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiSend')}"]`)!.click()
    act(send)
    await flushEffects()
    expect(agentHarness.run).not.toHaveBeenCalled()
    expect(composer.value).toBe('Review slide one')
    expect(container.textContent).toContain('Batch unavailable')
    act(send)
    await flushEffects()
    expect(agentHarness.run).toHaveBeenCalledOnce()
  })

  it('keeps a newer draft when the previous request fails during preparation', async () => {
    let rejectBatch!: (error: Error) => void
    vi.mocked(window.slidesApi.beginHistoryBatch).mockReturnValueOnce(new Promise((_,reject) => { rejectBatch = reject }))
    const { container } = mount(createElement(AiPanel, panelProps({ transport: {} })))
    const composer = container.querySelector('textarea')!
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, text)
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    type('First request')
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiSend')}"]`)!.click())
    await flushEffects()
    type('New draft')
    await act(async () => rejectBatch(new Error('Batch unavailable')))
    expect(composer.value).toBe('New draft')
    expect(container.textContent).toContain('Batch unavailable')
    expect(agentHarness.run).not.toHaveBeenCalled()
  })

  it('stops an unsent Web request while the undo batch is opening', async () => {
    let opened!: (value: boolean) => void
    vi.mocked(window.slidesApi.beginHistoryBatch).mockReturnValueOnce(new Promise(resolve => { opened = resolve }))
    const endRun = vi.fn()
    const { container } = mount(createElement(AiPanel, panelProps({
      transport: {}, assistantControl: { beginRun: () => 'turn', endRun, register: () => () => {} },
    })))
    const composer = container.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Review this deck')
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const click = (label: string) => act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
    click(t('aiSend'))
    await flushEffects()
    click(t('aiStop'))
    await act(async () => opened(true))
    expect(agentHarness.run).not.toHaveBeenCalled()
    expect(window.slidesApi.endHistoryBatch).toHaveBeenCalledOnce()
    expect(endRun).toHaveBeenCalledWith('turn', expect.objectContaining({ cancelled: true, failed: false }))
    expect(composer.value).toBe('Review this deck')
    click(t('aiSend'))
    await flushEffects()
    expect(agentHarness.run).toHaveBeenCalledOnce()
  })

  it('keeps a late preparation error and the previous draft out of a new chat', async () => {
    let fail!: (error: Error) => void
    const onBeforeRun = () => new Promise<void>((_, reject) => { fail = reject })
    const { container } = mount(createElement(AiPanel, panelProps({ transport: {}, onBeforeRun })))
    const composer = container.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Old draft')
      composer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiSend')}"]`)!.click())
    await flushEffects()
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiNewChat')}"]`)!.click())
    await act(async () => fail(new Error('Old request failed')))
    expect(composer.value).toBe('')
    expect(container.textContent).not.toContain('Old draft')
    expect(container.textContent).not.toContain('Old request failed')
    expect(agentHarness.run).not.toHaveBeenCalled()
  })

  it('does not start a pre-reset instruction when its delayed preparation completes', async () => {
    let finishPrevious!: () => void
    const before = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finishPrevious = resolve }))
    const props = (text: string, nonce: number) => panelProps({
      onBeforeRun: before, preset: { text, nonce, autoRun: true },
    })
    const { root, container } = mount(createElement(AiPanel, props('Old task', 1)))
    await flushEffects()
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiNewChat')}"]`)!.click())
    act(() => root.render(createElement(AiPanel, props('Fresh task', 2))))
    await flushEffects()
    await act(async () => finishPrevious())
    expect(agentHarness.run).toHaveBeenCalledExactlyOnceWith('Fresh task', [], undefined, { text: 'Fresh task', attachments: [] })
    expect(window.slidesApi.beginHistoryBatch).toHaveBeenCalledOnce()
  })

  it('waits for an opening undo batch to close before starting the fresh chat', async () => {
    let finishOpening!: (opened: boolean) => void
    const begin = vi.mocked(window.slidesApi.beginHistoryBatch)
      .mockImplementationOnce(() => new Promise(resolve => { finishOpening = resolve }))
    const end = vi.mocked(window.slidesApi.endHistoryBatch)
    const props = (text: string, nonce: number) => panelProps({ preset: { text, nonce, autoRun: true } })
    const { root, container } = mount(createElement(AiPanel, props('Old task', 1)))
    await flushEffects()
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiNewChat')}"]`)!.click())
    act(() => root.render(createElement(AiPanel, props('Fresh task', 2))))
    await flushEffects()
    expect(begin).toHaveBeenCalledOnce()
    expect(end).not.toHaveBeenCalled()
    await act(async () => finishOpening(true))
    expect(end).toHaveBeenCalledOnce()
    expect(end.mock.invocationCallOrder[0]).toBeLessThan(begin.mock.invocationCallOrder[1]!)
    expect(agentHarness.run).toHaveBeenCalledExactlyOnceWith('Fresh task', [], undefined, { text: 'Fresh task', attachments: [] })
  })

  it('retries an unconfirmed batch close before starting the next run', async () => {
    const begin = vi.mocked(window.slidesApi.beginHistoryBatch).mockResolvedValue(true)
    const end = vi.mocked(window.slidesApi.endHistoryBatch)
      .mockRejectedValueOnce(new Error('503 before dispatch'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValue(12)
    const props = (nonce: number) => panelProps({ preset: { text: 'Polish slides', nonce, autoRun: true } })
    const { root } = mount(createElement(AiPanel, props(1)))
    await flushEffects()
    expect(begin).toHaveBeenCalledTimes(1)
    act(() => agentHarness.events!.onDone?.({ text: 'Done', cancelled: false, turnLimit: false }))
    await flushEffects()
    expect(end).toHaveBeenCalledTimes(1)
    act(() => root.render(createElement(AiPanel, props(2))))
    await flushEffects()
    // The close retry fails; a new nested batch must not be opened.
    expect(begin).toHaveBeenCalledTimes(1)
    expect(agentHarness.run).toHaveBeenCalledTimes(1)
    act(() => root.render(createElement(AiPanel, props(3))))
    await flushEffects()
    expect(begin).toHaveBeenCalledTimes(2)
    expect(agentHarness.run).toHaveBeenCalledTimes(2)
  })

  it('closes a possibly opened batch after begin loses its response', async () => {
    const begin = vi.mocked(window.slidesApi.beginHistoryBatch).mockRejectedValueOnce(new Error('lost response'))
    const end = vi.mocked(window.slidesApi.endHistoryBatch).mockResolvedValue(null)
    mount(createElement(AiPanel, panelProps({ preset: { text: 'Polish slides', nonce: 1, autoRun: true } })))
    await flushEffects()
    expect(begin).toHaveBeenCalledTimes(1)
    expect(end).toHaveBeenCalledTimes(1)
    expect(agentHarness.run).not.toHaveBeenCalled()
  })

  it('persists a successful tool-only run so reopening can restore the completed turn', async () => {
    const appendChat = vi.fn(async () => undefined)
    Object.defineProperty(window, 'projectApi', {
      configurable: true,
      value: {
        resolveChat: vi.fn(async () => ({ projectId: 'default', chatId: 'deck-chat' })),
        loadChat: vi.fn(async () => []),
        appendChat,
        rebindChat: vi.fn(async () => ({ projectId: 'default', chatId: 'deck-chat' })),
      },
    })

    mount(createElement(AiPanel, panelProps({ currentFilePath: '/tmp/deck.pptx' })))
    await flushEffects()
    appendChat.mockClear()

    expect(agentHarness.events).not.toBeNull()
    act(() => {
      agentHarness.events!.onToolExecuted?.({
        call: { id: 'tool-1', name: 'apply_ops', input: { op: 'set_fill' } },
        execution: { summary: 'Changed the title fill', output: 'ok', mutated: true },
      })
      agentHarness.events!.onDone?.({ text: '', cancelled: false, turnLimit: false })
    })
    await flushEffects()

    expect(appendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'default',
        chatId: 'deck-chat',
        role: 'assistant',
        text: '',
        tools: [
          expect.objectContaining({
            name: 'apply_ops',
            summary: 'Changed the title fill',
            output: 'ok',
          }),
        ],
      }),
    )
  })

  it('keeps readable images and continues the run when another attachment read rejects', async () => {
    const readAttachmentImage = vi.fn(async (path: string) => {
      if (path.endsWith('good.png')) return { ok: true, base64: 'AAAA', mime: 'image/png' }
      throw new Error('attachment bridge unavailable')
    })
    Object.defineProperty(window, 'desktop', {
      configurable: true,
      value: { readAttachmentImage },
    })
    const attachments: AttachmentMeta[] = [
      { path: '/tmp/good.png', name: 'good.png', ext: 'png', sizeBytes: 128 },
      { path: '/tmp/bad.png', name: 'bad.png', ext: 'png', sizeBytes: 128 },
    ]

    mount(
      createElement(
        AiPanel,
        panelProps({
          preset: {
            text: 'Polish this slide',
            nonce: 1,
            autoRun: true,
            attachments,
          },
        }),
      ),
    )
    await flushEffects()

    expect(readAttachmentImage).toHaveBeenCalledWith('/tmp/good.png')
    expect(readAttachmentImage).toHaveBeenCalledWith('/tmp/bad.png')
    expect(agentHarness.run).toHaveBeenCalledWith('Polish this slide', [
      { base64: 'AAAA', mime: 'image/png' },
    ], undefined, { text: 'Polish this slide', attachments })
  })
})
