// The AI panel stays mounted while collapsed (rail only),
// so the conversation, draft, and in-flight runs survive collapse/expand.
import { assistantHasPendingWork } from '../../../packages/ui/src/assistant-pending-work'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { t } from '../src/renderer/i18n/locale'
import * as phasedContent from '../src/renderer/phased-content'
import { AiPanel } from '../src/renderer/ai/AiPanel'
import { AI_PROVIDERS, type AiSettings } from '../src/shared/ipc'
import type { AgentStreamRequest, AgentTransport, HarnessCheckpoint } from '@genoffice/agent-core'

const settings: AiSettings = {
  provider: 'anthropic',
  providers: Object.fromEntries(
    AI_PROVIDERS.map((p) => [p.id, { apiKey: '', model: p.defaultModel }]),
  ) as AiSettings['providers'],
}

function createEditor(): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: {
      type: 'doc',
      content: [
        {
          type: 'docParagraph',
          attrs: { docxIndex: 0 },
          content: [{ type: 'text', text: 'EVs market research' }],
        },
      ],
    },
  })
}

function mount(element: React.ReactElement): {
  container: HTMLElement
  root: Root
  cleanup: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(element))
  return {
    container,
    root,
    cleanup: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

function panelProps(editor: Editor, overrides: Record<string, unknown> = {}) {
  return {
    editor,
    blocks: [],
    settings,
    open: true,
    onExpand: () => {},
    onCollapse: () => {},
    ...overrides,
  }
}

/** Simulate typing into React's controlled textarea */
function typeInto(textarea: HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    setter.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeAll(() => {
  // jsdom has no scrollTo; the panel auto-scrolls its chat log
  Element.prototype.scrollTo ??= () => {}
})

describe('AiPanel collapse', () => {
  it('keeps the draft input across a collapse/expand cycle', () => {
    const editor = createEditor()
    const { container, root, cleanup } = mount(createElement(AiPanel, panelProps(editor)))

    const textarea = container.querySelector<HTMLTextAreaElement>('.ai-input-box textarea')
    expect(textarea).not.toBeNull()
    typeInto(textarea!, 'unsent draft')
    expect(textarea!.value).toBe('unsent draft')

    // collapse: only the rail is rendered, but the component stays mounted
    act(() => root.render(createElement(AiPanel, panelProps(editor, { open: false }))))
    expect(container.querySelector('.ai-input-box textarea')).toBeNull()
    expect(container.querySelector('.ai-rail')).not.toBeNull()

    expect(assistantHasPendingWork()).toBe(true)

    // expand: the draft is still there
    act(() => root.render(createElement(AiPanel, panelProps(editor, { open: true }))))
    const restored = container.querySelector<HTMLTextAreaElement>('.ai-input-box textarea')
    expect(restored).not.toBeNull()
    expect(restored!.value).toBe('unsent draft')

    typeInto(restored!, '')
    expect(assistantHasPendingWork()).toBe(false)
    cleanup()
    editor.destroy()
  })

  it('expands back through the rail button', () => {
    const editor = createEditor()
    const onExpand = vi.fn()
    const { container, cleanup } = mount(
      createElement(AiPanel, panelProps(editor, { open: false, onExpand })),
    )

    const rail = container.querySelector<HTMLButtonElement>('.ai-rail')
    expect(rail).not.toBeNull()
    act(() => rail!.click())
    expect(onExpand).toHaveBeenCalledTimes(1)

    cleanup()
    editor.destroy()
  })
})

describe('Word assistant send preparation', () => {
  it.each(['', 'New draft'])('releases Stop immediately while waiting for document content, with composer %j', async nextDraft => {
    let release!: () => void
    const wait = vi.spyOn(phasedContent, 'waitForFullContent').mockImplementationOnce(
      () => new Promise<void>(resolve => { release = resolve }),
    )
    const editor = createEditor()
    const transport = { stream: vi.fn(() => ({ cancel() {} })) }
    const panel = mount(createElement(AiPanel, panelProps(editor, { transport })))
    try {
      const textarea = panel.container.querySelector<HTMLTextAreaElement>('.ai-input-box textarea')!
      const button = (selector: string) => panel.container.querySelector<HTMLButtonElement>(selector)!
      const original = '  Check this paragraph  '
      typeInto(textarea, original)
      await act(async () => button('.ai-send-btn').click())
      expect(wait).toHaveBeenCalledOnce()
      if (nextDraft) typeInto(textarea, nextDraft)
      act(() => button('.ai-stop-btn').click())
      expect(panel.container.querySelector('.ai-stop-btn')).toBeNull()
      expect(textarea.value).toBe(nextDraft || original)
      expect(transport.stream).not.toHaveBeenCalled()
      await act(async () => button('.ai-send-btn').click())
      expect(transport.stream).toHaveBeenCalledOnce()
      await act(async () => release())
      expect(transport.stream).toHaveBeenCalledOnce()
      expect(panel.container.querySelector('.ai-stop-btn')).not.toBeNull()
    } finally {
      release?.()
      wait.mockRestore()
      panel.cleanup()
      editor.destroy()
    }
  })
})

describe('AiPanel Harness continuation', () => {
  const call = { id: 'call-1', name: 'delegate_agent_task', input: { instruction: 'Calculate total' } }
  const checkpoint: HarnessCheckpoint = {
    chatTurnId: 'original-turn', turns: 0, userIndex: 0, executedCalls: [],
    messages: [{ role: 'user', text: 'Calculate total' }, { role: 'assistant', text: '', toolCalls: [call] }],
  }
  const result = { id: call.id, name: call.name, output: '{"total":42}' }

  it('accepts a new request while an abandoned recovery is still pending', async () => {
    const editor = createEditor()
    let finishRecovery!: () => void
    const transport = { stream: vi.fn(() => ({ cancel() {} })) }
    const assistantRecovery = {
      continuationRevision: () => 'saved-v1', catalog: { entries: [{ id: 'model' }] },
      coding: {
        snapshot: () => [{ id: 'old', continuationModelId: 'model' }],
        subscribe: () => () => {},
        resume: () => new Promise<void>(resolve => { finishRecovery = resolve }),
      },
      fileChat: { resume: vi.fn() },
    }
    const assistantWorkspace = {
      panel: null, isOffice: () => true,
      fileHistory: { hasMessages: () => true, subscribe: () => () => {}, reset() {} },
    }
    const props = panelProps(editor, { transport, assistantRecovery, assistantWorkspace })
    const panel = mount(createElement(AiPanel, props))
    try {
      act(() => panel.container.querySelector<HTMLButtonElement>(`button[aria-label="${t('aiNewChatTitle')}"]`)!.click())
      await act(async () => panel.root.render(createElement(AiPanel, { ...props, preset: { text: 'Fresh task', nonce: 1, autoRun: true } })))
      expect(transport.stream).toHaveBeenCalledOnce()
      await act(async () => finishRecovery())
      expect(assistantRecovery.fileChat.resume).not.toHaveBeenCalled()
      expect(panel.container.querySelector('.ai-stop-btn')).not.toBeNull()
    } finally {
      panel.cleanup()
      editor.destroy()
    }
  })

  it.each([
    ['waits for a clean loaded revision and completes the original reply only once', false],
    ['does not resume after the document becomes dirty during a claim', true],
  ])('%s', async (_, dirtyDuringClaim) => {
    const editor = createEditor(), requests: AgentStreamRequest[] = []
    const finish = vi.fn(), beginRun = vi.fn(), claimed = vi.fn()
    let listener = () => {}, revision: string | undefined
    let releaseClaim!: () => void
    const claimGate = new Promise<void>(resolve => { releaseClaim = resolve })
    const transport: AgentTransport = {
      beginRun,
      stream(request, callbacks) {
        requests.push(request)
        queueMicrotask(() => { callbacks.onDelta('The total is 42.'); callbacks.onDone() })
        return { cancel() {} }
      },
    }
    const assistantRecovery = {
      continuationRevision: () => revision,
      catalog: { entries: [{ id: 'original-model' }] },
      coding: {
        snapshot: () => [
          { id: 'removed-1', continuationModelId: 'retired-model' },
          { id: 'removed-2', continuationModelId: 'retired-model' },
          { id: 'expired', continuationModelId: 'original-model' },
          { id: 'original-task', continuationModelId: 'original-model' },
        ],
        subscribe(next: () => void) { listener = next; return () => { listener = () => {} } },
        async resume(id: string) {
          claimed(id)
          if (id === 'expired') throw Error('Harness continuation unavailable')
          await claimGate
          return { checkpoint, result, modelId: 'original-model', revision: 'saved-v1' }
        },
      },
      fileChat: {
        async resume(turnId: string) {
          if (turnId !== 'original-turn') throw Error('Unexpected new chat turn')
          return { turnId, history: async () => [], text() {}, finish }
        },
      },
    }
    const render = () => createElement(AiPanel, panelProps(editor, { transport, assistantRecovery, recoveryRevision: revision }))
    const panel = mount(render())
    try {
      expect(claimed).not.toHaveBeenCalled()
      revision = 'saved-v1'
      await act(async () => panel.root.render(render()))
      expect(claimed.mock.calls).toEqual([['expired'], ['original-task']])
      await act(async () => { listener(); listener() })
      if (dirtyDuringClaim) {
        revision = undefined
        await act(async () => panel.root.render(render()))
      }
      await act(async () => { releaseClaim() })
      if (dirtyDuringClaim) {
        expect(beginRun).not.toHaveBeenCalled()
        expect(requests).toHaveLength(0)
        expect(finish).not.toHaveBeenCalled()
      } else {
        expect(beginRun).toHaveBeenCalledExactlyOnceWith('original-model')
        expect(requests).toHaveLength(1)
        expect(requests[0]?.messages).toEqual([...checkpoint.messages, { role: 'tool', results: [result] }])
        expect(finish).toHaveBeenCalledExactlyOnceWith('The total is 42.', false, undefined)
      }
      // The workspace transcript owns the original reply after refresh.
      expect(panel.container.querySelector('.ai-msg-assistant')).toBeNull()
      expect(panel.container.querySelector('.ai-msg-user')).toBeNull()
    } finally {
      panel.cleanup()
      editor.destroy()
    }
  })
})
