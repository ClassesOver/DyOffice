/**
 * Speaker notes tests (Task 3):
 *  1. Read notes (pptx that has a notesSlide)
 *  2. Write new notes (blank deck, no notesSlide → part auto-created)
 *  3. Write to a real pptx fixture → save+reopen roundtrip
 *  4. Iron rule: notesSlide bytes of slides without written notes stay unchanged
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  createBlankPptx,
  getSlideNotes,
  openPptx,
  savePptx,
  setSlideNotes,
  insertBlankSlide,
} from '../src/index'

const here = dirname(fileURLToPath(import.meta.url))
const fx = (name: string) => readFileSync(join(here, 'fixtures', name))

describe('speaker notes', () => {
  it('getSlideNotes returns empty string on a fresh deck without notes', async () => {
    const opened = await openPptx(await createBlankPptx())
    expect(getSlideNotes(opened.archive, opened.deck.slides[0]!.path)).toBe('')
  })

  it('getSlideNotes reads back immediately after setSlideNotes', async () => {
    const opened = await openPptx(await createBlankPptx())
    expect(setSlideNotes(opened, 0, 'first line\nsecond line')).toBe(true)
    expect(getSlideNotes(opened.archive, opened.deck.slides[0]!.path)).toBe(
      'first line\nsecond line',
    )
  })

  it('skips self-closing text runs when reading attributed text', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const slidePath = opened.deck.slides[0]!.path
    const notesRel = [...opened.archive.readRels(slidePath).values()].find((rel) =>
      rel.type.endsWith('/notesSlide'),
    )!
    const notesPath = `ppt/${notesRel.target.replace(/^\.\.\//, '')}`
    const xml = opened.archive.readText(notesPath)!
    opened.archive.entries.set(
      notesPath,
      Buffer.from(
        xml.replace(
          /<a:p>[\s\S]*?<\/a:p>/,
          '<a:p><a:r><a:rPr/><a:t/></a:r><a:r><a:rPr/><a:t xml:space="preserve">Hello world </a:t></a:r></a:p>',
        ),
      ),
    )
    expect(getSlideNotes(opened.archive, slidePath)).toBe('Hello world ')
  })

  it('preserves rich paragraphs and run formatting across notes edits, inserts and deletes', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const path = opened.deck.slides[0]!.path
    const body = '<a:bodyPr anchor="ctr"/><a:lstStyle><a:lvl1pPr marL="720"/></a:lstStyle>'
    const heading = '<a:p><a:pPr lvl="1"/><a:r><a:rPr b="1"/><a:t>Title</a:t></a:r></a:p>'
    const status = '<a:p><a:pPr algn="r"/><a:r><a:rPr i="1"/><a:t>Status: </a:t></a:r>' +
      '<a:r><a:rPr b="1"/><a:t>draft</a:t></a:r><a:endParaRPr lang="fr-FR"/></a:p>'
    const field = '<a:p><a:fld id="{C2B98877-44AD-43BA-B849-E5939FFEB4CF}" type="datetime1"><a:t>2026</a:t></a:fld></a:p>'
    const empty = '<a:p><a:endParaRPr lang="zh-CN"/></a:p>'
    const original = opened.archive.readText(part)!.replace(
      /<p:txBody>[^]*?<\/p:txBody>/, '<p:txBody>' + body + heading + status + field + empty + '</p:txBody>',
    )
    opened.archive.entries.set(part, Buffer.from(original))
    expect(getSlideNotes(opened.archive, path)).toBe('Title\nStatus: draft\n2026')
    expect(setSlideNotes(opened, 0, 'Title\nAdded\nStatus: ready & reviewed\n2026')).toBe(true)
    const changed = status.replace('>draft<', '>ready &amp; reviewed<')
    const updated = opened.archive.readText(part)!
    expect(updated).toContain(body + heading)
    expect(updated).toContain(changed + field + empty)
    const reopened = await openPptx(await savePptx(opened))
    expect(getSlideNotes(reopened.archive, path)).toBe('Title\nAdded\nStatus: ready & reviewed\n2026')
    setSlideNotes(reopened, 0, 'Title\nStatus: ready & reviewed\n2026')
    expect(reopened.archive.readText(part)).toBe(original.replace(status, changed))
  })

  it('retains styled runs and a live date field when a paragraph is split and joined', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const format = '<a:pPr lvl="1" algn="r"/>'
    const bold = (value: string) => '<a:r><a:rPr b="1"/><a:t>' + value + '</a:t></a:r>'
    const date = '<a:fld id="{C2B98877-44AD-43BA-B849-E5939FFEB4CF}" type="datetime1"><a:t>2026</a:t></a:fld>'
    const br = '<a:br><a:rPr i="1"/></a:br>'
    const source = '<a:p>' + format + bold('A &amp; B') + date + br + bold('End') + '</a:p>'
    const rich = opened.archive.readText(part)!.replace(/<a:p>[\s\S]*?<\/a:p>/, source)
    opened.archive.entries.set(part, Buffer.from(rich))
    expect(setSlideNotes(opened, 0, 'A &\n B2026\nEnd')).toBe(true)
    const split = '<a:p>' + format + bold('A &amp;') + '</a:p><a:p>' + format + bold(' B') + date + br + bold('End') + '</a:p>'
    expect(opened.archive.readText(part)).toBe(rich.replace(source, split))
    const reopened = await openPptx(await savePptx(opened))
    const path = reopened.deck.slides[0]!.path
    expect(getSlideNotes(reopened.archive, path)).toBe('A &\n B2026\nEnd')
    expect(setSlideNotes(reopened, 0, 'A & B2026\nEnd')).toBe(true)
    expect(reopened.archive.readText(part)).toBe(rich.replace(source, source.replace(bold('A &amp; B'), bold('A &amp;') + bold(' B'))))
  })

  it('preserves run styles and live fields when typing before saving a split or join', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const bold = (text: string) => '<a:r><a:rPr b="1"/><a:t>' + text + '</a:t></a:r>'
    const field = '<a:fld id="{C2B98877-44AD-43BA-B849-E5939FFEB4CF}" type="datetime1"><a:t>2026</a:t></a:fld>'
    const para = '<a:p><a:pPr algn="r"/>'
    const original = opened.archive.readText(part)!.replace(/<a:p>[\s\S]*?<\/a:p>/,
      para + bold('First item') + field + '</a:p>')
    opened.archive.entries.set(part, Buffer.from(original))
    expect(setSlideNotes(opened, 0, 'First\nnew item2026')).toBe(true)
    const split = original.replace(bold('First item'), bold('First') + '</a:p>' + para + bold('new item'))
    expect(opened.archive.readText(part)).toBe(split)
    const reopened = await openPptx(await savePptx(opened))
    expect(setSlideNotes(reopened, 0, 'Firstupdated item2026')).toBe(true)
    expect(reopened.archive.readText(part)).toBe(original.replace(bold('First item'), bold('First') + bold('updated item')))
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe('Firstupdated item2026')
  })

  it('keeps the existing paragraph boundary when multiple formatted paragraphs are split and edited', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const para = (style: string, text: string) => '<a:p><a:pPr algn="' + style +
      '"/><a:r><a:rPr lang="fr-FR"/><a:t>' + text + '</a:t></a:r></a:p>'
    const source = para('l', 'First item!') + para('r', 'Next item')
    const rich = opened.archive.readText(part)!.replace(/<a:p>[\s\S]*?<\/a:p>/, source)
    opened.archive.entries.set(part, Buffer.from(rich))
    expect(setSlideNotes(opened, 0, 'First\nnew item\nNext\nmore items')).toBe(true)
    const expected = para('l', 'First') + para('l', 'new item') + para('r', 'Next') + para('r', 'more items')
    expect(opened.archive.readText(part)).toBe(rich.replace(source, expected))
  })

  it('moves multiple breaks in one edit without copying paragraph IDs or losing scoped formatting', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const scope = ' xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"'
    const style = '<a:pPr algn="ctr"/>'
    const run = (value: string) => '<a:r><a:rPr i="1"/><a:t>' + value + '</a:t></a:r>'
    const para = (id: string) => '<a:p' + scope + ' a14:paraId="' + id + '">' + style
    const rich = opened.archive.readText(part)!.replace(/<a:p>[\s\S]*?<\/a:p>/,
      para('00000001') + run('Hello') + '</a:p><!--gap-->' + para('00000002') + run('World') + '</a:p>')
    opened.archive.entries.set(part, Buffer.from(rich))
    expect(setSlideNotes(opened, 0, 'Hel\nloWor\nld')).toBe(true)
    const xml = opened.archive.readText(part)!
    const next = '</a:p><a:p' + scope + '>' + style
    expect(xml).toContain(para('00000001') + run('Hel') + next + run('lo') + '<!--gap-->' + run('Wor') + next + run('ld') + '</a:p>')
    expect(xml.match(/a14:paraId=/g)).toHaveLength(1)
    expect(getSlideNotes(opened.archive, opened.deck.slides[0]!.path)).toBe('Hel\nloWor\nld')
  })

  it('keeps the second of two identical paragraphs and converts an edited field into styled text', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'placeholder')
    const part = 'ppt/notesSlides/notesSlide1.xml'
    const original = opened.archive.readText(part)!
    const first = '<a:p><a:fld id="{C2B98877-44AD-43BA-B849-E5939FFEB4CF}" type="datetime1"><a:rPr b="1"/><a:t>2026</a:t></a:fld></a:p>'
    const second = '<a:p><a:r><a:rPr i="1"/><a:t>2026</a:t></a:r></a:p>'
    const rich = original.replace(/<a:p>[\s\S]*?<\/a:p>/, first + second)
    opened.archive.entries.set(part, Buffer.from(rich))
    expect(setSlideNotes(opened, 0, 'Spring\n2026')).toBe(true)
    expect(opened.archive.readText(part)).toBe(rich.replace(first, '<a:p><a:r><a:rPr b="1"/><a:t>Spring</a:t></a:r></a:p>'))
  })

  it('replaces an empty notes-master list instead of duplicating it', async () => {
    const opened = await openPptx(await createBlankPptx())
    const presentationPath = 'ppt/presentation.xml'
    const presentation = opened.archive.readText(presentationPath)!
    opened.archive.entries.set(
      presentationPath,
      Buffer.from(
        presentation.replace('</p:sldMasterIdLst>', '</p:sldMasterIdLst><p:notesMasterIdLst/>'),
      ),
    )
    setSlideNotes(opened, 0, 'note')
    const updated = opened.archive.readText(presentationPath)!
    expect(updated.match(/<p:notesMasterIdLst\b/g)).toHaveLength(1)
    expect(updated).toMatch(
      /<p:notesMasterIdLst><p:notesMasterId r:id="rId\d+"\/><\/p:notesMasterIdLst>/,
    )
  })

  it('save → reopen persists notes (notesSlide part auto-created)', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'Introduce yourself first & special chars <test>')
    const reopened = await openPptx(await savePptx(opened))
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe(
      'Introduce yourself first & special chars <test>',
    )
    // notesSlide part is registered in [Content_Types].xml
    expect(reopened.archive.readText('[Content_Types].xml')).toContain('notesSlide+xml')
    // notesMaster has been created
    expect(reopened.archive.has('ppt/notesMasters/notesMaster1.xml')).toBe(true)
  })

  it('real pptx fixture → write notes → save+reopen correct', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    setSlideNotes(opened, 0, 'Speaker notes for the first slide')
    const reopened = await openPptx(await savePptx(opened))
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe(
      'Speaker notes for the first slide',
    )
    // Other slides' notes unmodified (no notesSlide, or original note bytes unchanged)
    if (opened.deck.slides.length > 1) {
      const slide1Before = getSlideNotes(opened.archive, opened.deck.slides[1]!.path)
      const slide1After = getSlideNotes(reopened.archive, reopened.deck.slides[1]!.path)
      expect(slide1After).toBe(slide1Before)
    }
  })

  it('clearing notes then saving: reopen returns empty string', async () => {
    const opened = await openPptx(await createBlankPptx())
    setSlideNotes(opened, 0, 'temporary note')
    setSlideNotes(opened, 0, '')
    expect(getSlideNotes(opened.archive, opened.deck.slides[0]!.path)).toBe('')
    const reopened = await openPptx(await savePptx(opened))
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe('')
  })

  it('iron rule: slides without written notes gain no notesSlide, existing notesSlide bytes unchanged', async () => {
    const opened = await openPptx(fx('01_standard_business.pptx'))
    const deck = opened.deck
    const _slidePath = deck.slides[0]!.path

    // If the fixture already has notesSlides, record the original bytes
    const notesPathBefore: string[] = []
    for (const s of deck.slides) {
      for (const rel of opened.archive.readRels(s.path).values()) {
        if (rel.type.endsWith('/notesSlide')) {
          const p = `ppt/${rel.target.replace(/^\.\.\//, '')}`
          notesPathBefore.push(p)
        }
      }
    }

    // Write notes only on page 0; leave other slides untouched
    setSlideNotes(opened, 0, 'only slide 0 changed')
    const saved = await savePptx(opened)
    const reopened = await openPptx(saved)

    // Multi-slide pptx: from slide 1 on, slides without written notes keep notesSlide bytes unchanged (or still absent)
    if (deck.slides.length > 1) {
      for (let i = 1; i < deck.slides.length; i++) {
        const sl = deck.slides[i]!
        let origNotes: string | null = null
        for (const rel of opened.archive.readRels(sl.path).values()) {
          if (rel.type.endsWith('/notesSlide')) {
            origNotes = opened.archive.readText(`ppt/${rel.target.replace(/^\.\.\//, '')}`)
          }
        }
        let afterNotes: string | null = null
        for (const rel of reopened.archive.readRels(reopened.deck.slides[i]!.path).values()) {
          if (rel.type.endsWith('/notesSlide')) {
            afterNotes = reopened.archive.readText(`ppt/${rel.target.replace(/^\.\.\//, '')}`)
          }
        }
        expect(afterNotes).toBe(origNotes)
      }
    }

    // Slide 0 notes were written correctly
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe(
      'only slide 0 changed',
    )
  })

  it('multiple slides: per-slide notes do not interfere', async () => {
    const opened = await openPptx(await createBlankPptx())
    // Insert a second slide
    insertBlankSlide(opened, 0)
    setSlideNotes(opened, 0, 'slide 0 notes')
    setSlideNotes(opened, 1, 'slide 1 notes')

    const reopened = await openPptx(await savePptx(opened))
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[0]!.path)).toBe('slide 0 notes')
    expect(getSlideNotes(reopened.archive, reopened.deck.slides[1]!.path)).toBe('slide 1 notes')
  })
})

/**
 * The body placeholder was matched with type="body" only, so a deck that
 * single-quotes its attributes read as having no notes at all and gained a
 * second body shape on the next write.
 */
describe('notes body placeholder matching', () => {
  const notesPathOf = (opened: Awaited<ReturnType<typeof openPptx>>): string =>
    [...opened.archive.entries.keys()].find((p) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(p),
    )!

  it('reads and rewrites a single-quoted body placeholder without adding a shape', async () => {
    const opened = await openPptx(await createBlankPptx())
    const slidePath = opened.deck.slides[0]!.path
    setSlideNotes(opened, 0, 'first')
    const notesPath = notesPathOf(opened)

    const original = opened.archive.readText(notesPath)!
    const singleQuoted = original.replace(
      '<p:ph type="body" idx="1"/>',
      `<p:ph type='body' idx='1'/>`,
    )
    expect(singleQuoted).not.toBe(original)
    opened.archive.entries.set(notesPath, Buffer.from(singleQuoted))

    // the existing placeholder is found, so the notes are not reported empty
    expect(getSlideNotes(opened.archive, slidePath)).toBe('first')
    expect(setSlideNotes(opened, 0, 'second')).toBe(true)
    // and the write patched that placeholder instead of appending a second one
    expect(opened.archive.readText(notesPath)!.match(/type=["']body["']/g)).toHaveLength(1)
    expect(getSlideNotes(opened.archive, slidePath)).toBe('second')
  })

  it('adds a body shape only when the notesSlide has no placeholder at all', async () => {
    const opened = await openPptx(await createBlankPptx())
    const slidePath = opened.deck.slides[0]!.path
    setSlideNotes(opened, 0, 'first')
    const notesPath = notesPathOf(opened)

    const stripped = opened.archive.readText(notesPath)!.replace(/<p:ph\b[^>]*\/>/g, '')
    opened.archive.entries.set(notesPath, Buffer.from(stripped))
    expect(getSlideNotes(opened.archive, slidePath)).toBe('')

    expect(setSlideNotes(opened, 0, 'added')).toBe(true)
    expect(opened.archive.readText(notesPath)!.match(/type=["']body["']/g)).toHaveLength(1)
    expect(getSlideNotes(opened.archive, slidePath)).toBe('added')
  })
})
