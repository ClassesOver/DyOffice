import { createElement, Fragment, useEffect, useSyncExternalStore, type ReactNode } from 'react'

import type { MarkdownNav } from './Markdown'

/** Host-owned routing; switching views never replaces the editor's chat loop. */
export interface AssistantWorkspace {
  fileHistory?: {
    subscribe(listener: () => void): () => void
    hasMessages(): boolean
    onThreadChange?(listener: () => void): () => void
    reset(): void
  }
  /** A host composer for devices following the thread without the document editing lease. */
  composer?: ReactNode
  panel: ReactNode
  conversation?(children: ReactNode, navs?: readonly MarkdownNav[]): ReactNode
  isOffice(): boolean
  submit(instruction: string, hasExtras: boolean): Promise<'office' | 'sent' | 'failed'>
}

const noHistory = () => false
const noSubscription = () => () => {}

export function useAssistantFileHistory(workspace?: AssistantWorkspace): boolean {
  const history = workspace?.fileHistory
  return useSyncExternalStore(history?.subscribe ?? noSubscription, history?.hasMessages ?? noHistory, noHistory)
}

/** Discard the editor's native loop and local rows when another device starts a new thread. */
export function useAssistantThreadChange(workspace: AssistantWorkspace | undefined, reset: () => void) {
  const history = workspace?.fileHistory
  useEffect(() => history?.onThreadChange?.(reset), [history, reset])
}

export function AssistantConversation({
  workspace,
  children,
  navs,
}: {
  workspace?: AssistantWorkspace | undefined
  children: ReactNode
  navs?: readonly MarkdownNav[]
}) {
  return createElement(
    Fragment,
    null,
    workspace?.conversation ? workspace.conversation(children, navs) : children,
  )
}
