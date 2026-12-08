import {fitExportStem} from '../../../../packages/ui/src/export-image-names'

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

/** Probe without creating or truncating an existing entry. */
async function newImageName(directory: FileSystemDirectoryHandle, name: string, checkAccess: () => void, language: 'en' | 'zh') {
  const ending = /(?:-p?\d+)?\.[^.]+$/i.exec(name)?.[0] ?? ''
  const stem = name.slice(0, name.length - ending.length)
  for (let copy = 1; copy <= 1000; copy++) {
    checkAccess()
    const suffix = ` (${copy})${ending}`
    const candidate = copy === 1 ? name : fitExportStem(stem, suffix) + suffix
    try {
      await directory.getFileHandle(candidate)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return candidate
      if (!(error instanceof DOMException) || error.name !== 'TypeMismatchError') throw error
      // A directory of the same name also occupies the name.
    }
  }
  throw new Error(language === 'zh' ? '同名图片过多，请选择其他文件夹。' : 'Too many files share this name. Choose another folder.')
}

// A suffix can also be another export's original name. Use one lock for all
// folder writes in this origin, not one per requested name. Rendering and
// choosing the folder stay outside the lock.
let localImageWrite: Promise<unknown> = Promise.resolve()
async function serializeImageWrite(write: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks
  if (locks) return locks.request('dyoffice:write-page-image-folder', write)
  // Browsers without Web Locks can only coordinate writers in this context.
  const next = localImageWrite.then(write)
  localImageWrite = next.catch(() => {})
  return next
}

export async function writePageImageFolder(
  directory: FileSystemDirectoryHandle,
  names: readonly string[],
  pages: AsyncIterable<Blob | Uint8Array<ArrayBuffer>>,
  checkAccess: () => void,
  language: 'en' | 'zh',
): Promise<string> {
  let saved = 0, writingName: string | undefined
  try {
    for await (const {name,image} of namedPageImages(names,pages,language)) {
      await serializeImageWrite(async () => {
        writingName = await newImageName(directory,name,checkAccess,language)
        checkAccess()
        const file = await directory.getFileHandle(writingName, {create:true})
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
      })
      saved++
      writingName = undefined
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const name = writingName ?? names[saved]
    throw new Error(language === 'zh'
      ? `已保存 ${saved} / ${names.length} 张图片到 ${directory.name}。${name ? name+'：' : ''}${reason}`
      : `Saved ${saved} / ${names.length} images to ${directory.name}. ${name ? name+': ' : ''}${reason}`)
  }
  return directory.name
}

