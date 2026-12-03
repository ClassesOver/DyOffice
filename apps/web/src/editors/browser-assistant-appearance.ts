import {applyAiPanelPrefs,setAiPanelStorage} from '@genoffice/ui'
import {DEFAULT_AI_PANEL_PREFS, isAiFontSize, type AiPanelPrefs, type AiPanelSide} from '@genoffice/ui/ai-panel-prefs'
import type {AssistantPreferences} from '../../../../packages/web-contracts/src/preferences'
import type {PublicSettings} from '../../../../packages/web-contracts/src/api'
import {createLocalShellClient} from '../shell/local-client'
import {createLocalPreferencesSession} from '../shell/local-preferences-session'
import type {WorkspaceOpenFrame} from './browser-document-command'
import {createAssistantPreferenceSync} from './assistant-preference-sync'
import {applyBrowserEditorTheme} from './browser-editor-theme'
import {publishBrowserAuthor} from './browser-editor-author'
import {publishBrowserAutoSaveDefault} from './browser-autosave-default'

type BrowserAssistantPreferences = AssistantPreferences & Pick<PublicSettings,'showAssistant'>

const attributes = ['data-web-ai-show-sidebar', 'data-web-ai-panel-side', 'data-web-ai-font-size', 'data-web-ai-custom-font-size', 'data-web-ai-spellcheck', 'data-web-ai-open-in-new-docs', 'data-web-ai-show-ask-trigger']

/** Publish saved account preferences to a mounted workspace document. */
export function publishBrowserAssistantPreferences(root: HTMLElement, prefs: BrowserAssistantPreferences): void {
  root.dataset.webAiShowSidebar = String(prefs.showAssistant !== false)
  root.dataset.webAiPanelSide = prefs.aiPanelSide ?? DEFAULT_AI_PANEL_PREFS.side
  root.dataset.webAiFontSize = prefs.aiFontSize ?? DEFAULT_AI_PANEL_PREFS.fontSize
  root.dataset.webAiCustomFontSize = String(prefs.aiCustomFontSize ?? DEFAULT_AI_PANEL_PREFS.customFontSize)
  root.dataset.webAiSpellcheck = String(prefs.aiSpellcheck ?? DEFAULT_AI_PANEL_PREFS.spellcheck)
  root.dataset.webAiOpenInNewDocs = String(prefs.aiOpenInNewDocs === true)
  root.dataset.webAiShowAskTrigger = String(prefs.aiShowAskTrigger ?? DEFAULT_AI_PANEL_PREFS.showAiAskTrigger)
}

/** Apply account appearance on top of the editor's own dock state. */
export async function installBrowserAssistantPreferences(prefs: BrowserAssistantPreferences = {}, initial: AiPanelPrefs = DEFAULT_AI_PANEL_PREFS) {
  const root = document.documentElement
  const guest = new URLSearchParams(window.location.search).get('guest') === '1'
  if (guest) root.dataset.webAccountName = 'DSH'
  const accountWindow = window.parent === window && !guest
  const client = createLocalShellClient()
  let panelPrefs = initial
  let standalone: ReturnType<typeof createLocalPreferencesSession> | undefined
  let sync: ReturnType<typeof createAssistantPreferenceSync<BrowserAssistantPreferences>>
  let scope: string | undefined
  let pendingScope: Promise<void> | undefined
  const loadScope = () => pendingScope ??= (async () => {
    const signal = AbortSignal.timeout(4000)
    const binding = accountWindow ? await client.bindSession(undefined,signal) : undefined
    const {deploymentId,user} = await (binding ?? client).request<{deploymentId:string;user:{id:string;username:string;displayName?:string}}>('/api/v1/auth/me','GET',undefined,signal)
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
    if (typeof deploymentId !== 'string' || typeof user?.id !== 'string' || !uuid.test(deploymentId) || !uuid.test(user.id)) return
    const accountName = user.displayName?.trim() || user.username
    if (accountName) root.dataset.webAccountName = accountName
    scope = `dyoffice:assistant:${deploymentId}:${user.id}:`
    if (binding) {
      standalone = createLocalPreferencesSession(client)
      standalone.bind(binding)
      sync = createAssistantPreferenceSync([deploymentId,user.id],standalone.preferences.getPreferences,saved => {
        applyBrowserEditorTheme(root,saved)
        publishBrowserAssistantPreferences(root,saved)
        publishBrowserAutoSaveDefault(root,saved)
        publishBrowserAuthor(root,saved)
        apply()
      })
      client.onSessionEnded(() => sync?.close())
      void sync?.refresh()
    }
  })().catch(() => { pendingScope = undefined })
  setAiPanelStorage({
    getItem: key => { try { return scope ? localStorage.getItem(scope+key) : null } catch { return null } },
    setItem: (key, value) => {
      try { if (scope) localStorage.setItem(scope+key,value) } catch { /* Storage is optional. */ }
    },
  })
  const withAppearance = (base = panelPrefs): AiPanelPrefs => {
    const {webAiShowSidebar, webAiPanelSide, webAiFontSize, webAiCustomFontSize, webAiSpellcheck, webAiOpenInNewDocs, webAiShowAskTrigger} = root.dataset
    return {
      ...base,
      showAiSidebar: base.showAiSidebar && (webAiShowSidebar === undefined ? prefs.showAssistant !== false : webAiShowSidebar === 'true'),
      side: webAiPanelSide === 'left' || webAiPanelSide === 'right' ? webAiPanelSide : prefs.aiPanelSide ?? base.side,
      fontSize: isAiFontSize(webAiFontSize) ? webAiFontSize : prefs.aiFontSize ?? base.fontSize,
      customFontSize: webAiCustomFontSize === undefined ? prefs.aiCustomFontSize ?? base.customFontSize : Number(webAiCustomFontSize),
      spellcheck: webAiSpellcheck === undefined ? prefs.aiSpellcheck ?? base.spellcheck : webAiSpellcheck === 'true',
      openInNewDocs: webAiOpenInNewDocs === undefined ? prefs.aiOpenInNewDocs === true : webAiOpenInNewDocs === 'true',
      showAiAskTrigger: webAiShowAskTrigger === undefined ? prefs.aiShowAskTrigger ?? base.showAiAskTrigger : webAiShowAskTrigger === 'true',
    }
  }
  const apply = () => applyAiPanelPrefs(withAppearance())
  // Width is restored on first render even when new documents start collapsed.
  if (!guest) await loadScope()
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(apply).observe(root, {attributeFilter: attributes})
  }
  apply()
  return {
    withAppearance,
    async movePanel(side: AiPanelSide, proof: string | undefined): Promise<AiPanelPrefs> {
      if (!proof) throw new Error('Assistant session unavailable')
      let saved: BrowserAssistantPreferences
      if (window.parent !== window) {
        const frame = window.frameElement as WorkspaceOpenFrame | null
        if (!frame?.isConnected || frame.ownerDocument.defaultView !== window.parent || !frame.dyofficeSaveAssistantSide) throw new Error('Workspace session unavailable')
        saved = await frame.dyofficeSaveAssistantSide(side,proof)
      } else {
        await loadScope()
        const binding = await client.bindSession(proof)
        standalone ??= createLocalPreferencesSession(client)
        standalone.bind(binding)
        saved = await standalone.preferences.updatePreferences({aiPanelSide:side})
        sync?.saved()
      }
      publishBrowserAssistantPreferences(root,saved)
      apply()
      return withAppearance()
    },
    updatePanelPrefs(patch: Partial<AiPanelPrefs>) {
      panelPrefs = {...panelPrefs, ...patch}
      const next = withAppearance()
      applyAiPanelPrefs(next)
      return next
    },
  }
}
