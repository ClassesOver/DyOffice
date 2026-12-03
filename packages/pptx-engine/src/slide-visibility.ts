// Match complete quoted attributes so embedded "show=" text belongs to its own value.
const SLIDE_TAG = /<p:sld(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/
const ATTRIBUTE = /\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function showAttribute(tag: string) {
  for (const attribute of tag.matchAll(ATTRIBUTE)) {
    if (attribute[1] === 'show') return attribute
  }
  return undefined
}

export function readSlideHiddenXml(bodyPrefix: string): boolean {
  const tag = SLIDE_TAG.exec(bodyPrefix)
  if (!tag) return false
  const attribute = showAttribute(tag[0])
  const value = (attribute?.[2] ?? attribute?.[3])?.trim()
  return value === '0' || value === 'false'
}

export function patchSlideHiddenXml(bodyPrefix: string, hidden: boolean): string {
  return bodyPrefix.replace(SLIDE_TAG, tag => {
    const attribute = showAttribute(tag)
    if (attribute) tag = tag.slice(0, attribute.index) + tag.slice(attribute.index + attribute[0].length)
    return hidden ? tag.replace(/(\/?>)$/, ' show="0"$1') : tag
  })
}
