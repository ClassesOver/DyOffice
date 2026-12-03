export function imageDirectoryPicker(stage: Window) {
  const browser = stage as Window & {
    showDirectoryPicker?: (options: {mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>
  }
  return browser.showDirectoryPicker?.bind(browser)
}

export async function* namedPageImages<T>(
  names: readonly string[], pages: AsyncIterable<T>, language: 'en' | 'zh' = 'en',
) {
  let count = 0
  const mismatch = () => new Error(language === 'zh'
    ? `预计生成 ${names.length} 张图片，实际收到 ${count} 张。`
    : `Expected ${names.length} images, received ${count}.`)
  for await (const image of pages) {
    const name = names[count++]
    if (name === undefined) throw mismatch()
    yield {name,image}
  }
  if (count !== names.length) throw mismatch()
}

export async function writePageImageFolder(
  directory: FileSystemDirectoryHandle,
  names: readonly string[],
  pages: AsyncIterable<Blob | Uint8Array<ArrayBuffer>>,
  checkAccess: () => void,
  language: 'en' | 'zh',
): Promise<string> {
  let saved = 0
  try {
    for await (const {name,image} of namedPageImages(names,pages,language)) {
      checkAccess()
      const file = await directory.getFileHandle(name, {create:true})
      const stream = await file.createWritable()
      try {
        checkAccess()
        await stream.write(image)
        checkAccess()
        await stream.close()
      } catch (error) {
        await stream.abort().catch(() => {})
        throw error
      }
      saved++
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const name = names[saved]
    throw new Error(language === 'zh'
      ? `已保存 ${saved} / ${names.length} 张图片到 ${directory.name}。${name ? name+'：' : ''}${reason}`
      : `Saved ${saved} / ${names.length} images to ${directory.name}. ${name ? name+': ' : ''}${reason}`)
  }
  return directory.name
}
