import { useLayoutEffect } from 'react'

// One renderer can host both a document assistant and a read-only file chat.
let pendingPanels = 0

export function useAssistantPendingWork(pending: boolean): void {
  useLayoutEffect(() => {
    if (!pending) return
    pendingPanels++
    return () => { pendingPanels-- }
  }, [pending])
}

export function assistantHasPendingWork(): boolean {
  return pendingPanels > 0
}
