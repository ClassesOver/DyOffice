import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { csvToXlsxBuffer } from '../src/gateway/csv-import-xlsx'
import { readSheetRows } from '../src/gateway/xlsx-gateway'

/**
 * Reading a worksheet as plain text rows: the reader a data source (a mail
 * merge recipient list) needs — the values as the file stores them, not the
 * workbook's editable model. genoffice#2097.
 */

/** a workbook whose cells live in the shared string table, as Excel writes them */
async function sharedStringWorkbook(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Recipients" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>',
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  )
  zip.file(
    'xl/sharedStrings.xml',
    '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2"><si><t>Name</t></si><si><t>Ada</t></si></sst>',
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v> +&#49; </v></c><c r="B2" t="s"><v> </v></c><c r="C2" t="s"><v>0x1</v></c><c r="D2" t="s"><v>1e0</v></c><c r="E2" t="s"><v>0</v></c></row>' +
      '</sheetData></worksheet>',
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

/** a workbook with a date-styled cell, a time-styled cell and a plain number */
async function datedWorkbook(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Dates" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>',
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  )
  zip.file(
    'xl/styles.xml',
    '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy&quot;\u5e74&quot;m&quot;\u6708&quot;d&quot;\u65e5&quot;"/><numFmt numFmtId="165" formatCode="#,##0.00"/></numFmts>' +
      '<cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="20"/></cellXfs></styleSheet>',
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Joined</t></is></c><c r="B1" t="inlineStr"><is><t>Custom</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c><c r="D1" t="inlineStr"><is><t>At</t></is></c></row>' +
      '<row r="2"><c r="A2" s="1" t="n"><v>45930</v></c><c r="B2" s="2"><v>45930.5</v></c><c r="C2" s="3"><v>45930</v></c><c r="D2" s="4"><v>0.5</v></c></row>' +
      '<row r="3"><c r="A3" s="1"><v>0x10</v></c><c r="B3" s="1"><v></v></c><c r="C3" s="1"><v>1e999</v></c><c r="D3" s="4"><v>.5e0</v></c></row>' +
      '</sheetData></worksheet>',
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

describe('readSheetRows', () => {
  it('reads a date-styled number as a date and leaves other numbers alone', async () => {
    const rows = await readSheetRows(await datedWorkbook())
    expect(rows[1]).toEqual(['2025-09-30', '2025-09-30 12:00:00', '45930', '12:00:00'])
    expect(rows[2]).toEqual(['0x10', '', '1e999', '12:00:00'])
  })

  it.each([
    [false, [59, 60, 60.5, 61], ['1900-02-28', '1900-02-29', '1900-02-29 12:00:00', '1900-03-01']],
    [true, [0, 0.5, 1, 60], ['1904-01-01', '1904-01-01 12:00:00', '1904-01-02', '1904-03-01']],
  ] as const)('reads calendar dates around the Excel epoch (1904: %s)', async (date1904, values, expected) => {
    const zip = await JSZip.loadAsync(await datedWorkbook())
    const workbook = 'xl/workbook.xml', sheet = 'xl/worksheets/sheet1.xml'
    zip.file(workbook, (await zip.file(workbook)!.async('string')).replace('<sheets>', `<workbookPr date1904="${Number(date1904)}"/><sheets>`))
    const cells = values.map(value => `<c s="1"><v>${value}</v></c>`).join('')
    zip.file(sheet, (await zip.file(sheet)!.async('string')).replace('</sheetData>', `<row r="4">${cells}</row></sheetData>`))
    expect((await readSheetRows(await zip.generateAsync({ type: 'nodebuffer' })))[3]).toEqual(expected)
  })

  it('classifies regional built-in calendars and minute-second clocks by their format patterns', async () => {
    const zip = await JSZip.loadAsync(await datedWorkbook())
    const styles = 'xl/styles.xml', sheet = 'xl/worksheets/sheet1.xml'
    const ids = [71, 72, 73, 74, 77, 81, 45, 47, 78, 80, 67]
    const formats = ids.map(id => `<xf numFmtId="${id}"/>`).join('')
    zip.file(styles, (await zip.file(styles)!.async('string')).replace('<cellXfs count="5">', `<cellXfs count="${5 + ids.length}">`).replace('</cellXfs>', formats + '</cellXfs>'))
    const cells = ids.map((_, index) => `<c s="${index + 5}"><v>45930.75</v></c>`).join('')
    zip.file(sheet, (await zip.file(sheet)!.async('string')).replace('</sheetData>', `<row r="4">${cells}</row></sheetData>`))
    expect((await readSheetRows(await zip.generateAsync({ type: 'nodebuffer' })))[3]).toEqual([
      ...Array(6).fill('2025-09-30 18:00:00'), ...Array(4).fill('18:00:00'), '45930.75',
    ])
  })

  it('keeps calendar days out of clock fields even for whole-day and custom time formats', async () => {
    const zip = await JSZip.loadAsync(await datedWorkbook())
    const styles = 'xl/styles.xml', sheet = 'xl/worksheets/sheet1.xml'
    zip.file(styles, (await zip.file(styles)!.async('string')).replace('formatCode="#,##0.00"', 'formatCode="hh:mm:ss AM/PM"'))
    zip.file(sheet, (await zip.file(sheet)!.async('string')).replace('</sheetData>',
      '<row r="4"><c s="3"><v>45930.75</v></c><c s="4"><v>45930</v></c></row></sheetData>'))
    expect((await readSheetRows(await zip.generateAsync({ type: 'nodebuffer' })))[3]).toEqual(['18:00:00', '00:00:00'])
  })

  it.each([false, true])('keeps elapsed hours and minutes independent of the workbook epoch (1904: %s)', async date1904 => {
    const zip = await JSZip.loadAsync(await datedWorkbook())
    const replace = async (path: string, before: string, after: string) => {
      zip.file(path, (await zip.file(path)!.async('string')).replace(before, after))
    }
    await replace('xl/workbook.xml', '<sheets>', `<workbookPr date1904="${Number(date1904)}"/><sheets>`)
    await replace('xl/styles.xml', '<numFmts count="2">', '<numFmts count="3">')
    await replace('xl/styles.xml', '<cellXfs count="5">', '<cellXfs count="7">')
    await replace('xl/styles.xml', '</numFmts>', '<numFmt numFmtId="166" formatCode="[m]"/></numFmts>')
    await replace('xl/styles.xml', '</cellXfs>', '<xf numFmtId="46"/><xf numFmtId="166"/></cellXfs>')
    await replace('xl/worksheets/sheet1.xml', '</sheetData>', '<row r="4"><c s="5"><v>1.5</v></c><c s="6"><f>1+0.5</f><v>1.5</v></c></row></sheetData>')
    expect((await readSheetRows(await zip.generateAsync({ type: 'nodebuffer' })))[3]).toEqual(['36:00:00', '2160'])
  })

  it.each([
    ["<s:workbookPr xmlns:s='http://schemas.openxmlformats.org/spreadsheetml/2006/main' date1904='true'/>", '2029-10-01'],
    ['<!-- <workbookPr date1904="1"/> --><workbookPr date1904="0"/>', '2025-09-30'],
    ['<extLst><ext><workbookPr date1904="1"/></ext></extLst>', '2025-09-30'],
    ['<workbookPr xmlns="urn:extension" date1904="1"/>', '2025-09-30'],
  ])('uses only the workbook date system when reading dates: %s', async (properties, day) => {
    const zip = await JSZip.loadAsync(await datedWorkbook())
    const path = 'xl/workbook.xml'
    zip.file(path, (await zip.file(path)!.async('string')).replace('<sheets>', properties + '<sheets>'))
    const rows = await readSheetRows(await zip.generateAsync({ type: 'nodebuffer' }))
    expect(rows[1]).toEqual([day, day + ' 12:00:00', '45930', '12:00:00'])
  })

  it('reads the first sheet as rows of text', async () => {
    const buffer = await csvToXlsxBuffer('Name,Age\nAda,36\nGrace,45\n')
    expect(await readSheetRows(buffer)).toEqual([
      ['Name', 'Age'],
      ['Ada', '36'],
      ['Grace', '45'],
    ])
  })

  it('reads decimal shared string indices and leaves invalid indices blank', async () => {
    expect(await readSheetRows(await sharedStringWorkbook())).toEqual([
      ['Name'],
      ['Ada', '', '', '', 'Name'],
    ])
  })

  it.each(['', 's:'])('reads inline recipient names without phonetics or extension text (prefix %j)', async prefix => {
    const zip = await JSZip.loadAsync(await sharedStringWorkbook())
    const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    const xml = `<worksheet xmlns="${ns}" xmlns:s="${ns}" xmlns:e="urn:extension"><sheetData>
      <row r="1"><c t="s"><v>0</v></c></row><row r="2"/>
      <row r="3"><c t="inlineStr"><is><r><t> 李 </t></r><r><t xml:space="preserve"> 明</t></r>
        <rPh sb="0" eb="1"><t>lǐ</t></rPh><e:extra><t>ignored</t></e:extra></is></c></row>
    </sheetData></worksheet>`
    zip.file('xl/worksheets/sheet1.xml', xml.replace(/<(\/?)(worksheet|sheetData|row|c|is|r|rPh|t|v)(?=[\s/>])/g, `<$1${prefix}$2`))
    expect(await readSheetRows(await zip.generateAsync({type:'nodebuffer'}))).toEqual([['Name'], [], ['李 明']])
  })

  it('charges each occurrence of a shared string toward the worksheet text limit', async () => {
    const buffer = await sharedStringWorkbook()
    const limits = {
      zip: { maxParts: 10, maxPartBytes: 2048, maxTotalBytes: 8192 },
      rows: 2, columns: 5, cellCharacters: 4, totalCharacters: 10,
    }
    await expect(readSheetRows(buffer, undefined, limits)).rejects.toThrow('Worksheet text exceeds its size limit.')
    await expect(readSheetRows(buffer, undefined, { ...limits, totalCharacters: 11 }))
      .resolves.toEqual([['Name'], ['Ada', '', '', '', 'Name']])
  })

  it('keeps a cell that holds a comma inside a quoted field', async () => {
    const buffer = await csvToXlsxBuffer('Name,Note\n"Ada","a, b"\n')
    expect(await readSheetRows(buffer)).toEqual([
      ['Name', 'Note'],
      ['Ada', 'a, b'],
    ])
  })

  it('reads a sheet that is not the first one when it is named', async () => {
    const buffer = await csvToXlsxBuffer('Name\nAda\n', 'Recipients')
    expect(await readSheetRows(buffer, 'Recipients')).toEqual([['Name'], ['Ada']])
  })

  it('reports a workbook without a readable worksheet', async () => {
    const empty = await csvToXlsxBuffer('Name\nAda\n')
    await expect(readSheetRows(empty, 'Missing')).rejects.toThrow(/Missing/)
  })
})
