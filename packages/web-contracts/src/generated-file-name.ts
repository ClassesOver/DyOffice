export function fitFileStem(stem: string, ending: string) {
  const encoder = new TextEncoder()
  let fitted = '', size = encoder.encode(ending).length
  for (const character of stem) {
    size += encoder.encode(character).length
    if (size > 255) break
    fitted += character
  }
  return fitted
}

export function generatedFileName(title:string,extension:string){
  const cleaned=title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,'_').trim().replace(/^\.+/,'').trim()
  const stem=Array.from(cleaned).slice(0,80).join('').trim()||'Untitled'
  return fitFileStem(stem,extension)+extension
}
