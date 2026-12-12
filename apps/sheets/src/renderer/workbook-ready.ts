import { LifecycleService, LifecycleStages, type Univer } from '@univerjs/core'

interface WorkbookHost {
  onWorkbookOpened?(): void
  onOpenFailed?(): void
}

export async function reportWorkbookOpened(
  univer: Univer,
  currentHost: () => WorkbookHost | null | undefined,
): Promise<void> {
  // Fast range reads can beat the first render. The filter UI registers its
  // commands in onRendered, after the workbook and its values are accessible.
  try {
    await univer.__getInjector().get(LifecycleService).onStage(LifecycleStages.Rendered)
  } catch {
    // Disposal rejects outstanding stage waits. A closed or replaced workbook
    // no longer owns the host's loading state.
    currentHost()?.onOpenFailed?.()
    return
  }
  currentHost()?.onWorkbookOpened?.()
}
