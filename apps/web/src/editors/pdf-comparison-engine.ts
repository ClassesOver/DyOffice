/** Cache only a finished engine. Each in-flight load belongs to its reader. */
export function createPdfComparisonEngine(loadWasm: (signal?: AbortSignal) => Promise<Blob>) {
  let cached: Blob | undefined
  return async (signal?: AbortSignal): Promise<Blob> => {
    signal?.throwIfAborted()
    if (cached) return cached
    const wasm = await loadWasm(signal)
    signal?.throwIfAborted()
    return cached ??= wasm
  }
}
