import {AgentLoop, type AgentTransport} from '@genoffice/agent-core'
import type {createFileChat} from './file-chat'

/** Taking the edit lease replaces the composer, but the reply still belongs to this file thread. */
export function createReadOnlyFileReply(chat: ReturnType<typeof createFileChat>, transport: AgentTransport) {
  const listeners = new Set<() => void>()
  let state = {busy: false, error: ''}

  function publish(busy: boolean, error = '') {
    state = {busy, error}
    for (const notify of listeners) notify()
  }

  const loop = new AgentLoop({
    transport,
    skill: {
      id: 'file-conversation',
      systemPrompt: 'Continue the conversation using its messages. This device has no document editing lease or document tools.',
      tools: [],
      executeTool() { throw new Error('No document tools are available in this view.') },
    },
    events: {
      onDone: () => publish(false),
      onError: message => publish(false, message),
    },
  })

  let view = chat.viewKey()
  const unsubscribe = chat.subscribe(() => {
    const nextView = chat.viewKey()
    if (view === nextView) return
    view = nextView
    loop.reset()
    publish(false)
  })

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    send(text: string) {
      if (!text || loop.busy) return
      publish(true)
      loop.run(text, undefined, undefined, {text, renderFromTranscript: true})
    },
    clearError() { if (state.error) publish(false) },
    stop: () => loop.cancel(),
    dispose() {
      unsubscribe()
      listeners.clear()
      loop.reset()
    },
  }
}
