import {downloadBrowserFile} from '../editors/browser-download'

/** Called only after the session-bound request completes and the view is still mounted. */
export function offerSourceResultDownload(json: string, resultId: string) {
  downloadBrowserFile(new Blob([json], {type: 'application/json'}), resultId + '.json')
}
