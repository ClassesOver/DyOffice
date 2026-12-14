import type {PublicSettings} from '../../../../packages/web-contracts/src/api'
import {observeEditorAttribute} from './browser-editor-theme'

type AuthorPreference = Pick<PublicSettings, 'authorName'>

export function publishBrowserAuthor(root: HTMLElement, prefs: AuthorPreference) {
  if (prefs.authorName !== undefined) root.dataset.webAuthorName = prefs.authorName
}

export function browserEditorAuthor(prefs: AuthorPreference) {
  const root = typeof document === 'undefined' ? undefined : document.documentElement
  const read = () => (root?.dataset.webAuthorName ?? prefs.authorName)?.trim() || root?.dataset.webAccountName || ''
  return {
    getAuthorName: async () => read(),
    onAuthorNameChanged: (handler: (name: string) => void) =>
      observeEditorAttribute(root, ['data-web-author-name','data-web-account-name'], read, handler),
  }
}
