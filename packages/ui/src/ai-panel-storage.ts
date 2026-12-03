type AiPanelStorage = Pick<Storage, 'getItem' | 'setItem'>

let accountStorage: AiPanelStorage | undefined

/** Browser editors supply storage for the current account before mounting the dock. */
export function setAiPanelStorage(storage: AiPanelStorage): void {
  accountStorage = storage
}

export function getAiPanelStorage(): AiPanelStorage {
  return accountStorage ?? localStorage
}
