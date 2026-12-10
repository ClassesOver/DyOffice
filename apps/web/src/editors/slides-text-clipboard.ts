import {DECK_LINK_PROTOCOLS, decodeLinkTarget} from '../../../slides/src/shared/run-link'

const textTags = new Set('a b blockquote br div em font h1 h2 h3 h4 h5 h6 i li ol p s span strike strong sub sup table tbody td tfoot th thead tr u ul del'.split(' '))
const textStyles = ['color', 'font-family', 'font-size', 'font-style', 'font-weight', 'text-align',
  'text-decoration-line', 'vertical-align', 'white-space']
const richTextAttributes = new Map([
  ['td', ['colspan', 'rowspan']], ['th', ['colspan', 'rowspan']],
  ['font', ['face', 'color', 'size']], ['ul', ['type']],
  ['ol', ['type', 'start', 'reversed']], ['li', ['type', 'value']],
])

/** Project clipboard HTML onto the text runs the slide editor can save. Parse in an inert
 * template so pictures and other embedded content never load in the editor. */
function clipboardRuns(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const node of Array.from(template.content.querySelectorAll('*'))) {
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
        /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|IFRAME|OBJECT|HEAD|IMG|VIDEO|AUDIO)$/.test(node.tagName)) {
      node.remove()
      continue
    }
    const tag = node.localName
    const clean = template.content.ownerDocument.createElement(textTags.has(tag) ? tag : 'span')
    const source = node as HTMLElement
    for (const property of textStyles) {
      clean.style.setProperty(property, source.style.getPropertyValue(property))
    }
    const attributes = richTextAttributes.get(tag) ?? []
    for (const attribute of attributes) {
      const value = source.getAttribute(attribute)
      if (value !== null) clean.setAttribute(attribute, value)
    }
    if (tag === 'ol' || tag === 'ul' || tag === 'li') {
      clean.style.listStyleType = source.style.listStyleType
    }
    if (tag === 'a') {
      const href = source.getAttribute('href')
      const link = decodeLinkTarget(href)
      if (href && link && (link.kind !== 'url' || URL.canParse(href) && DECK_LINK_PROTOCOLS.includes(new URL(href).protocol))) {
        clean.setAttribute('href', href)
      }
    }
    while (node.firstChild) clean.appendChild(node.firstChild)
    node.replaceWith(clean)
  }
  return template.content.textContent || template.content.querySelector('br') ? template.innerHTML : ''
}

function pasteSelection(target: HTMLElement): (() => boolean) | undefined {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    if (target.readOnly || target.disabled || target.selectionStart === null) return
    const {selectionStart, selectionEnd, value} = target
    return () => target.selectionStart === selectionStart && target.selectionEnd === selectionEnd && target.value === value
  }
  const selection = document.getSelection()
  if (!target.isContentEditable || !selection?.rangeCount ||
      !target.contains(selection.anchorNode) || !target.contains(selection.focusNode)) return
  const {anchorNode, anchorOffset, focusNode, focusOffset} = selection
  return () => selection.anchorNode === anchorNode && selection.anchorOffset === anchorOffset &&
    selection.focusNode === focusNode && selection.focusOffset === focusOffset
}

export async function pasteSlideText(stillCurrent: () => boolean): Promise<void> {
  const target = document.activeElement
  if (!(target instanceof HTMLElement)) return
  const sameSelection = pasteSelection(target)
  if (!sameSelection) return
  const clipboard = navigator.clipboard
  let value = '', command = 'insertText'
  if (target.isContentEditable && clipboard?.read) {
    const items = await clipboard.read()
    let failed = false
    for (const item of items) {
      for (const type of ['text/html', 'text/plain']) {
        if (!item.types.includes(type)) continue
        try {
          const text = await (await item.getType(type)).text()
          value = type === 'text/html' ? clipboardRuns(text) : text
        } catch {
          failed = true
          continue
        }
        if (value) {
          command = type === 'text/html' ? 'insertHTML' : 'insertText'
          break
        }
      }
      if (value) break
    }
    if (!value && failed) value = await clipboard.readText()
  } else {
    value = await clipboard.readText()
  }
  if (value && target.isConnected && document.activeElement === target && sameSelection() && stillCurrent()) {
    // Chromium records this insertion in the text editor's native undo stack.
    if (!document.execCommand(command, false, value)) throw Error('Clipboard insertion unavailable')
  }
}
