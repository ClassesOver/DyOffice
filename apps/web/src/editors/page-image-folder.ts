export function imageDirectoryPicker(stage: Window) {
  const browser = stage as Window & {
    showDirectoryPicker?: (options: {mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>
  }
  return browser.showDirectoryPicker?.bind(browser)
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
    for await (const page of pages) {
      checkAccess()
      const file = await directory.getFileHandle(names[saved]!, {create:true})
      const stream = await file.createWritable()
      try {
        checkAccess()
        await stream.write(page)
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
    throw new Error(language === 'zh'
      ? `已保存 ${saved} / ${names.length} 张图片到 ${directory.name}。${names[saved]}：${reason}`
      : `Saved ${saved} / ${names.length} images to ${directory.name}. ${names[saved]}: ${reason}`)
  }
  return directory.name
}
