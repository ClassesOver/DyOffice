interface SaveConfirmationOptions {
  isDisposed(): boolean
  confirm(): Promise<unknown>
  clearError(): void
  showError(): void
  changed(): void
}

export function createSaveConfirmation(options: SaveConfirmationOptions) {
  let pending = false

  async function run(): Promise<void> {
    if (pending || options.isDisposed()) return
    pending = true
    try {
      options.clearError()
      options.changed()
      await options.confirm()
    } catch {
      if (!options.isDisposed()) options.showError()
    } finally {
      pending = false
      if (!options.isDisposed()) options.changed()
    }
  }

  return {run, pending: () => pending}
}
