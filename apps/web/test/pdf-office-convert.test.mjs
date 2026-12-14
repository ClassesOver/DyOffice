import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {beginMarkedContent,endMarkedContent,PDFDocument,setTextRenderingMode} from 'pdf-lib'
import JSZip from 'jszip'
import {PNG} from 'pngjs'
import {encryptDocument} from '../../pdf/src/main/pdf-crypt.ts'
import {createIsolatedPdfOfficeConversionJob,createPdfOfficeConversionJob} from '../server/src/pdf/convert-office-job.mjs'
import {findFontCovering} from '@genoffice/font-metrics'
import {loadPdfium} from '../../../packages/pdf2docx/tests/helpers/wasm.ts'
import {buildImagePdf,buildListPdf,buildMultilingualPdf,buildTablePdf} from '../../../packages/pdf2docx/tests/helpers/fixtures.ts'

test('PDF to Markdown reconstructs the source table',async()=>{
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await buildTablePdf()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'md'}}))
 const markdown=bytes.toString('utf8')
 assert.match(markdown,/Before the table\./)
 assert.match(markdown,/\|\s*Name\s*\|\s*Qty\s*\|\s*Price\s*\|/)
 assert.match(markdown,/\|\s*Total\s*\|\s*wide merged cell/)
})

test('PDF to HTML exports images and table structure as a standalone document',async()=>{
 const pdf=await PDFDocument.load(await buildImagePdf())
 const table=await PDFDocument.load(await buildTablePdf())
 const [page]=await pdf.copyPages(table,[0])
 pdf.addPage(page)
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await pdf.save()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'html',title:'Figures & tables'}}))
 const html=bytes.toString('utf8')
 assert.match(html,/^<!DOCTYPE html>/)
 assert.match(html,/<title>Figures &amp; tables<\/title>/)
 assert.match(html,/<meta http-equiv="Content-Security-Policy"[^>]*img-src data:/)
 assert.match(html,/Figure below:/)
 assert.match(html,/<img\b[^>]*src="data:image\/png;base64,[A-Za-z0-9+/]+=*"/)
 assert.match(html,/<td\b[^>]*colspan="2"[^>]*>/)
 assert.match(html,/<td\b[^>]*style="[^"]*border-(top|bottom|left|right):/)
})

test('PDF to HTML preserves Word list markers in the source worker',async()=>{
 const job=createPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await buildListPdf()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'html'}}))
 const html=bytes.toString('utf8')
 assert.match(html,/[•●]\s*<span[^>]*>apples and pears/)
 assert.match(html,/2\.[^<]*<span[^>]*>second step done/)
})

test('PDF to Markdown reports pages without extractable text',async()=>{
 const pdf=await PDFDocument.create()
 pdf.addPage().drawRectangle({x:100,y:100,width:100,height:100})
 const job=createIsolatedPdfOfficeConversionJob()
 await assert.rejects(job.execute(Buffer.from(await pdf.save()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'md'}})),{code:'PDF_CONVERSION_NO_TEXT'})
})

test('PDF Office conversion respects the copy permission and accepts the owner password',async()=>{
 const {PDFDocument:NativePDFDocument}=createRequire(new URL('../../pdf/package.json',import.meta.url))('pdf-lib')
 const pdf=await NativePDFDocument.create()
 pdf.addPage().drawText('Restricted report')
 encryptDocument(pdf,{
  userPassword:'reader-pass',ownerPassword:'owner-pass',
  permissions:{printing:true,modifying:false,annotating:false,copying:false},
 })
 const bytes=Buffer.from(await pdf.save({useObjectStreams:false}))
 const job=createIsolatedPdfOfficeConversionJob()
 const convert=password=>job.execute(bytes,JSON.stringify({version:1,action:'convertOffice',operation:{format:'docx',password}}))
 await assert.rejects(convert('invalid'),{code:'PASSWORD'})
 await assert.rejects(convert('reader-pass'),{code:'PDF_COPY_RESTRICTED'})
 const {bytes:docx}=await convert('owner-pass')
 const zip=await JSZip.loadAsync(docx)
 assert.match(await zip.file('word/document.xml').async('string'),/Restricted report/)
})

test('PDF Office conversion bounds total page geometry before running the converter',async()=>{
 const pdf=await PDFDocument.create()
 for(let page=0;page<16;page++)pdf.addPage([1600,1600])
 const job=createIsolatedPdfOfficeConversionJob()
 await assert.rejects(job.execute(Buffer.from(await pdf.save()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'pptx'}})),{code:'PDF_CONVERSION_LIMIT'})
})

test('PDF to Excel reports when an image-only scan needs OCR',async()=>{
 const pdf=await PDFDocument.create()
 const scan=new PNG({width:600,height:800})
 scan.data.fill(255)
 for(let line=50;line<750;line+=20){
  for(let y=line;y<line+6;y++)scan.data.fill(32,(y*600+50)*4,(y*600+550)*4)
 }
 const image=await pdf.embedPng(PNG.sync.write(scan))
 pdf.addPage([600,800]).drawImage(image,{x:0,y:0,width:600,height:800})
 const job=createIsolatedPdfOfficeConversionJob()
 await assert.rejects(job.execute(Buffer.from(await pdf.save()),
  JSON.stringify({version:1,action:'convertOffice',operation:{format:'xlsx'}})),{code:'PDF_CONVERSION_NEEDS_OCR'})
})

test('Excel conversion recovers only explicitly marked short OCR layers on scans',async()=>{
 const pdf=await PDFDocument.create()
 const png=new PNG({width:120,height:80})
 png.data.fill(255)
 const paper=await pdf.embedPng(PNG.sync.write(png))
 for(const kind of ['marked','unmarked','mixed']){
  const page=pdf.addPage([120,80])
  page.drawImage(paper,{x:0,y:0,width:120,height:80})
  page.pushOperators(setTextRenderingMode(3))
  if(kind!=='unmarked')page.pushOperators(beginMarkedContent('GenOfficeOCR'))
  page.drawText('Title',{x:12,y:52,size:14})
  if(kind!=='unmarked')page.pushOperators(endMarkedContent())
  if(kind==='mixed')page.drawText('Hidden',{x:12,y:24,size:14})
 }
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await pdf.save()),JSON.stringify({version:1,action:'convertOffice',operation:{format:'xlsx'}}))
 const workbook=await JSZip.loadAsync(bytes)
 const sheet=index=>workbook.file('xl/worksheets/sheet'+index+'.xml').async('string')
 assert.match(await sheet(1),/Title/)
 assert.doesNotMatch(await sheet(2),/Title/)
 assert.doesNotMatch(await sheet(3),/Title|Hidden/)
})

const rtlFont=findFontCovering('رقم 25 هنا')
test('PDF Office copies keep an Arabic sentence and its left-to-right number together',{skip:!rtlFont},async()=>{
 const text='رقم 25 هنا'
 // The PDF writer places glyphs from left to right. The digit run retains its visual order.
 const input=Buffer.from(await buildMultilingualPdf(await loadPdfium(),rtlFont,[{text:'انه 25 مقر',x:300,y:700}]))
 const job=createIsolatedPdfOfficeConversionJob()
 for(const [format,part,tag] of [
  ['docx','word/document.xml','w:p'],['xlsx','xl/worksheets/sheet1.xml','c'],['pptx','ppt/slides/slide1.xml','a:p'],
 ]){
  const {bytes}=await job.execute(input,JSON.stringify({version:1,action:'convertOffice',operation:{format}}))
  const zip=await JSZip.loadAsync(bytes)
  const xml=await zip.file(part).async('string')
  const blocks=xml.match(new RegExp('<'+tag+'(?=[ >])[^>]*>[\\s\\S]*?</'+tag+'>','g'))??[]
  assert.ok(blocks.some(block=>block.replace(/<[^>]+>/g,'')===text),format)
 }
})

const numericFont=findFontCovering('١٬٢٣٤٫٥٠۴۵٫۳٪٠٠٧')
test('Excel conversion writes Arabic and Persian numbers as numeric cells',{skip:!numericFont},async()=>{
 const lines=['١٬٢٣٤٫٥٠','۴۵٫۳٪','٠٠٧'].map((text,i)=>({text,x:120,y:700-i*50}))
 const input=Buffer.from(await buildMultilingualPdf(await loadPdfium(),numericFont,lines))
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(input,JSON.stringify({version:1,action:'convertOffice',operation:{format:'xlsx'}}))
 const workbook=await JSZip.loadAsync(bytes)
 const sheet=await workbook.file('xl/worksheets/sheet1.xml').async('string')
 assert.match(sheet,/<v>1234\.5<\/v>/)
 assert.match(sheet,/<v>0\.453<\/v>/)
 assert.match(sheet,/>٠٠٧</)
})

test('Excel conversion retains the displayed decimal places of a PDF price',async()=>{
 const pdf=await PDFDocument.create()
 pdf.addPage().drawText('$0.0050',{x:100,y:700})
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await pdf.save()),JSON.stringify({version:1,action:'convertOffice',operation:{format:'xlsx'}}))
 const workbook=await JSZip.loadAsync(bytes)
 const sheet=await workbook.file('xl/worksheets/sheet1.xml').async('string')
 const styles=await workbook.file('xl/styles.xml').async('string')
 const cell=/<c\b[^>]*\bs="(\d+)"[^>]*><v>0\.005<\/v><\/c>/.exec(sheet)
 assert.ok(cell,'expected a numeric price with a cell style')
 const formats=/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)[1].match(/<xf\b[^>]*>/g)
 const id=/numFmtId="(\d+)"/.exec(formats[Number(cell[1])])[1]
 assert.ok(styles.includes('<numFmt numFmtId="'+id+'" formatCode="&quot;$&quot;#,##0.0000"/>'))
})

test('Word, Markdown and HTML recover text from a paper scan',{skip:process.env.DYOFFICE_TEST_PDF_OCR!=='1'},async()=>{
 const pdf=await PDFDocument.create()
 for(const name of ['smoke-en.png','smoke-zh.png']){
  const scan=await pdf.embedPng(await readFile(new URL('../../../packages/pdf2docx/ocr-helper/fixtures/'+name,import.meta.url)))
  const page=pdf.addPage([scan.width/2,scan.height/2])
  page.drawImage(scan,{x:0,y:0,width:page.getWidth(),height:page.getHeight()})
 }
 const job=createIsolatedPdfOfficeConversionJob()
 const input=Buffer.from(await pdf.save())
 for(const format of ['docx','md','html']){
  const {bytes}=await job.execute(input,JSON.stringify({version:1,action:'convertOffice',operation:{format}}))
  const output=format==='docx' ? await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string') : bytes.toString('utf8')
  const text=output.replace(/<[^>]+>/g,'')
  assert.match(text,/quick brown fox/i,format)
  assert.match(text,/扫描文件识别测试/,format)
 }
})

test('scanned PDF to Word retains a dark image with a text caption as artwork',{skip:process.env.DYOFFICE_TEST_PDF_OCR!=='1'},async()=>{
 const caption=PNG.sync.read(await readFile(new URL('../../../packages/pdf2docx/ocr-helper/fixtures/smoke-en.png',import.meta.url)))
 const dark=new PNG({width:caption.width,height:caption.height*3})
 for(let i=3;i<dark.data.length;i+=4)dark.data[i]=255
 PNG.bitblt(caption,dark,0,0,caption.width,caption.height,0,caption.height)
 const pdf=await PDFDocument.create(),scan=await pdf.embedPng(PNG.sync.write(dark))
 pdf.addPage([scan.width/2,scan.height/2]).drawImage(scan,{x:0,y:0,width:scan.width/2,height:scan.height/2})
 const job=createIsolatedPdfOfficeConversionJob()
 const {bytes}=await job.execute(Buffer.from(await pdf.save()),JSON.stringify({version:1,action:'convertOffice',operation:{format:'docx'}}))
 const zip=await JSZip.loadAsync(bytes)
 const xml=await zip.file('word/document.xml').async('string')
 assert.match(xml,/<w:drawing>/)
 assert.doesNotMatch(xml.replace(/<[^>]+>/g,''),/quick brown fox/i)
})
