import type { ParsedDocFull } from '@genoffice/docx-engine'

export type BrowserImageExport = (
  pages: HTMLElement[],
  name: string,
  fonts: ParsedDocFull['embeddedFonts'],
  strutFaces: readonly FontFace[],
  active: () => boolean,
) => Promise<string>
export type BrowserPageExport = { active: () => boolean; images?: BrowserImageExport }

export type BrowserImageFolderExport = {
  label: string
  run: (render: (images: BrowserImageExport) => Promise<boolean>) => Promise<boolean>
}
