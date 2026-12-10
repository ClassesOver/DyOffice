import {afterEach,expect,test,vi} from 'vitest'
import {act,createElement as h} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import JSZip from 'jszip'
import {DocumentPreview} from '../../src/shell/DocumentPreview'
let root:Root,host:HTMLDivElement
const metadata=(revision='r1')=>({file:{fileId:'a',revision},downloadEndpoint:`/api/v1/files/a/content?revision=${revision}`})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.restoreAllMocks()})
async function mount(request:()=>Promise<ReturnType<typeof metadata>>,sourceRevision?:string,format:'docx'|'xlsx'|'pptx'='xlsx'){Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});host=document.createElement('div');document.body.append(host);root=createRoot(host);await act(async()=>root.render(h(DocumentPreview,{fileId:'a',name:'a.'+format,format,request,sourceRevision})))}
const retry=()=>[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='重新加载预览')!
async function bytes(){const zip=new JSZip();zip.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1"><v>42</v></c></row></sheetData></worksheet>');return zip.generateAsync({type:'uint8array'})}
test.each(['metadata','content'])('a failed %s request can retry the latest revision without closing the tab',async stage=>{
 const data=await bytes();let fail=true
 const request=vi.fn(async()=>{if(fail&&stage==='metadata')throw Error('unavailable');return metadata(fail?'r1':'r2')})
 const fetch=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>fail?new Response(null,{status:503}):new Response(data))
 await mount(request)
 expect(host.textContent).toContain('无法生成只读预览');expect(retry()).toBeTruthy()
 fail=false;await act(async()=>retry().click())
 await vi.waitFor(()=>expect(host.querySelector('td')?.textContent).toBe('42'))
 expect(request).toHaveBeenCalledTimes(2)
 expect(fetch).toHaveBeenLastCalledWith('/api/v1/files/a/content?revision=r2',expect.anything())
 expect(host.querySelector('a')?.getAttribute('href')).toContain('revision=r2')
 expect(host.textContent).not.toContain('无法生成只读预览')
})
test('pending retry prevents duplicate requests and removes the previous download address',async()=>{
 let finish!:(value:ReturnType<typeof metadata>)=>void,count=0
 const request=vi.fn(async()=>{if(++count===1)return metadata();return new Promise<ReturnType<typeof metadata>>(resolve=>{finish=resolve})})
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(null,{status:503}))
 await mount(request)
 const button=retry();expect(button).toBeTruthy()
 await act(async()=>{button.click();button.click()})
 expect(request).toHaveBeenCalledTimes(2)
 expect(host.querySelector('a')).toBeNull()
 await act(async()=>finish(metadata('r2')))
})

test('a late retry response cannot publish an old download address after changing documents',async()=>{
 const data=await bytes();let finish!:(value:ReturnType<typeof metadata>)=>void,count=0
 const request=vi.fn(async(path?:string)=>{if(path?.endsWith('/b'))return {file:{fileId:'b',revision:'b1'},downloadEndpoint:'/api/v1/files/b/content?revision=b1'};if(++count===1)throw Error('unavailable');return new Promise<ReturnType<typeof metadata>>(resolve=>{finish=resolve})})
 const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(data))
 await mount(request);await act(async()=>retry().click())
 await act(async()=>root.render(h(DocumentPreview,{fileId:'b',name:'b.xlsx',format:'xlsx',request})))
 await vi.waitFor(()=>expect(host.querySelector('td')?.textContent).toBe('42'))
 await act(async()=>finish(metadata('late-a')))
 expect(host.querySelector('a')?.getAttribute('href')).toBe('/api/v1/files/b/content?revision=b1')
 expect(fetch).toHaveBeenCalledTimes(1)
})

test('retrying a citation after the source changes never offers the newer bytes',async()=>{
 const request=vi.fn().mockResolvedValueOnce(metadata()).mockResolvedValueOnce(metadata('r2'))
 const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(null,{status:503}))
 await mount(request,'r1')
 await act(async()=>retry().click())
 expect(host.textContent).toContain('引用的版本已失效')
 expect(host.querySelector('a')).toBeNull()
 expect(retry()).toBeUndefined()
 expect(fetch).toHaveBeenCalledTimes(1)
})

test.each(['http://schemas.openxmlformats.org/wordprocessingml/2006/main','http://purl.oclc.org/ooxml/wordprocessingml/main'])('Word preview displays current paragraphs and table cells (%s)',async ns=>{
 const zip=new JSZip()
 zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/report.xml"/></Relationships>')
 zip.file('word/report.xml',`<x:document xmlns:x="${ns}"><x:body>
 <x:p><x:r><x:rPr><x:strike x:val="1"/></x:rPr><x:t>原文</x:t><x:tab/></x:r><x:del><x:r><x:delText>删除</x:delText></x:r></x:del><x:ins><x:r><x:rPr><x:strike x:val="0"/><x:dstrike x:val="off"/></x:rPr><x:t>新增</x:t></x:r></x:ins><x:moveFrom><x:r><x:t>移出</x:t></x:r></x:moveFrom>
 <x:hyperlink><x:r><x:br/><x:t>链接</x:t></x:r></x:hyperlink><x:r><x:rPr><x:vanish/></x:rPr><x:t>隐藏</x:t></x:r></x:p>
 <x:tbl><x:tr><x:trPr><x:del/></x:trPr><x:tc><x:p><x:r><x:t>删除行</x:t></x:r></x:p></x:tc></x:tr><x:tr><x:tc><x:p><x:r><x:instrText>指令</x:instrText><x:t>项目</x:t></x:r></x:p></x:tc><x:tc><x:p><x:r><x:t>金额</x:t></x:r></x:p></x:tc></x:tr></x:tbl>
 <x:p><x:r><x:t>H</x:t></x:r><x:r><x:rPr><x:vertAlign x:val="subscript"/></x:rPr><x:t>2</x:t></x:r><x:r><x:t>O · cm</x:t></x:r><x:r><x:rPr><x:vertAlign x:val="superscript"/><x:dstrike/></x:rPr><x:t>3</x:t></x:r></x:p>
 <x:p><x:r><x:ruby><x:rubyPr><x:lid x:val="ja-JP"/></x:rubyPr><x:rt><x:r><x:t>とう</x:t></x:r><x:r><x:t>きょう</x:t></x:r><x:r><x:rPr><x:vanish/></x:rPr><x:t>隐藏</x:t></x:r></x:rt><x:rubyBase><x:r><x:t>東京</x:t></x:r></x:rubyBase></x:ruby></x:r></x:p>
 <x:p><x:moveTo><x:r><x:t>结尾</x:t></x:r></x:moveTo></x:p></x:body></x:document>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata(),undefined,'docx')
 await vi.waitFor(()=>expect(host.querySelector('article')).not.toBeNull())
 expect([...host.querySelectorAll('article > p')].map(p=>p.textContent)).toEqual(['原文\t新增\n链接','H2O · cm3','東京とうきょう','结尾'])
 expect([...host.querySelectorAll('article td')].map(c=>c.textContent)).toEqual(['项目','金额'])
 expect(host.querySelector('article sub')?.textContent).toBe('2')
 expect(host.querySelector('article sup')?.textContent).toBe('3')
 expect([...host.querySelectorAll('article s')].map(run=>run.textContent)).toEqual(['原文\t','3'])
 expect(host.querySelector<HTMLElement>('article sup s')?.style.textDecorationStyle).toBe('double')
 expect(host.querySelector('article ruby > rt[lang="ja-JP"]')?.textContent).toBe('とうきょう')
 expect(host.querySelector('article a')).toBeNull()
 expect(host.textContent).not.toMatch(/删除|移出|隐藏|指令/)
})

test('Word preview aligns merged cells across grid gaps, revision wrappers and nested tables',async()=>{
 const zip=new JSZip()
 const cell=(text:string,props='')=>`<w:tc><w:tcPr>${props}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
 const gap='<w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/></w:trPr>'
 const span='<w:gridSpan w:val="2"/>'
 const nested='<w:tbl><w:tr>'+cell('nested',span)+'</w:tr></w:tbl>'
 zip.file('word/document.xml',`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>
 <w:tr>${gap}${cell('region',span+'<w:vMerge w:val="restart"/>')}${cell('Jan')}</w:tr>
 <w:tr><w:trPr><w:del/></w:trPr>${cell('removed')}</w:tr>
 <w:ins><w:tr>${gap}<w:sdt><w:sdtContent>${cell('',span+'<w:vMerge/>')}</w:sdtContent></w:sdt>${cell('Feb').replace('</w:tc>',nested+'</w:tc>')}</w:tr></w:ins>
 <w:tr>${cell('total','<w:hMerge w:val="restart"/>')}${cell('','<w:hMerge/>')}${cell('end')}</w:tr>
 </w:tbl></w:body></w:document>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata(),undefined,'docx')
 await vi.waitFor(()=>expect(host.querySelector('article table')).not.toBeNull())
 const table=host.querySelector('article table') as HTMLTableElement
 expect([...table.rows].map(row=>[...row.cells].map(cell=>[cell.textContent,cell.colSpan,cell.rowSpan]))).toEqual([
  [['',1,1],['region',2,2],['Jan',1,1],['',1,1]],
  [['',1,1],['Febnested',1,1],['',1,1]],
  [['total',2,1],['end',1,1]],
 ])
 expect(table.querySelector('table')?.rows[0]?.cells[0]?.colSpan).toBe(2)
})

test('a sparse sheet displays the original row numbers and column letters',async()=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c r="A1"><v>1</v></c></row><row r="100"><c r="AA100"><v>27</v></c><c><v>28</v></c><c r="GS100"><v>outside</v></c><c><v>also outside</v></c></row><row><c><v>101</v></c></row><row><c r="B120"><v>120</v></c></row></sheetData></worksheet>')
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 const rows=[...host.querySelectorAll('tbody tr')]
 expect(rows.map(row=>row.querySelector('th[scope=row]')?.textContent)).toEqual(['1','100','101','120'])
 const columns=[...host.querySelectorAll('th[scope=col]')].map(cell=>cell.textContent)
 expect(columns.slice(25)).toEqual(['Z','AA','AB'])
 expect(host.textContent).not.toContain('outside')
 expect(rows[1].querySelectorAll('td')[26].textContent).toBe('27')
 expect(rows[1].querySelectorAll('td')[27].textContent).toBe('28')
})

test.each([
 ['zoomScale="150" zoomScaleNormal="90"',150],
 ['zoomScale="0" zoomScaleNormal="85"',85],
 ['view="pageLayout" zoomScale="75" zoomScaleNormal="130"',130],
 ['view="pageBreakPreview" zoomScale="75"',undefined],
 ['zoomScale="900"',400],
 ['zoomScale="3"',10],
 ['zoomScale="bad"',undefined],
 ['zoomScale="0x90" zoomScaleNormal="85"',85],
] as const)('worksheet preview restores normal-view zoom for %s',async(attributes,expected)=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml',`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" ${attributes}/></sheetViews><sheetData/></worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect(host.querySelector('table')?.style.zoom||'1').toBe(String((expected??100)/100))
})

test.each([true,false])('formula view %s preserves shared references and cached value mode',async(enabled)=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml',`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" showFormulas="${enabled?1:0}"/></sheetViews>
 <sheetData><row r="4" hidden="1"><c r="A4"><f t="shared" si="0" ref="A4:B5">B2+$C$1</f><v>4</v></c></row>
 <row r="5"><c r="B5"><f t="shared" si="0"/><v>7</v></c><c t="str"><f>"done"</f><v>done</v></c><c><f>SUM(A1:A2)</f></c><c t="b"><v>1</v></c></row></sheetData></worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect([...host.querySelectorAll('td')].map(cell=>cell.textContent)).toEqual(enabled?['','=C3+$C$1','="done"','=SUM(A1:A2)','TRUE']:['','7','done','','TRUE'])
})

test('workbook previews keep visible sheet order and original coordinates across hidden rows and columns',async()=>{
 const zip=new JSZip()
 const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main',rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 const sheets=[['4','hidden'],['3','visible'],['2','veryHidden'],['1','visible']]
 zip.file('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>${sheets.map(([id,state])=>`<sheet name="Page ${id}" state="${state}" r:id="r${id}"/>`).join('')}</sheets></workbook>`)
 zip.file('xl/_rels/workbook.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map(([id])=>`<Relationship Id="r${id}" Type="${rel}/worksheet" Target="worksheets/sheet${id}.xml"/>`).join('')}</Relationships>`)
 for(const [id] of sheets)zip.file(`xl/worksheets/sheet${id}.xml`,`<worksheet xmlns="${ns}"><sheetViews><sheetView workbookViewId="1" rightToLeft="1" showRowColHeaders="0" showGridLines="0"/><sheetView workbookViewId="0" rightToLeft="${id==='3'?'true':'0'}" ${id==='3'?'showGridLines="false"':'showRowColHeaders="0"'}/></sheetViews><sheetFormatPr defaultColWidth="11.5"/><cols><col min="2" max="3" hidden="1"/><col min="3" max="4" width="22"/><col min="4" max="4" width="-1"/></cols><sheetData>
  <row hidden="true"><c r="A12"><v>hidden row</v></c></row><row><c><v>${id}</v></c><c><v>hidden B</v></c><c><v>hidden C</v></c><c><v>D13</v></c></row>
 </sheetData></worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 const grids=[...host.querySelectorAll('table')]
 expect(grids.map(grid=>grid.parentElement?.dir)).toEqual(['rtl','ltr'])
 expect(grids[0].querySelector('td')?.dir).toBe('auto')
 expect(grids.map(grid=>[...grid.querySelectorAll('td')].map(cell=>cell.textContent))).toEqual([['3','D13'],['1','D13']])
 expect(grids[0].querySelector('td')?.style.borderStyle).not.toBe('solid')
 expect(grids[1].querySelector('td')?.style.borderStyle).toBe('solid')
 expect(grids[1].querySelector('th')).toBeNull()
 expect(grids.map(grid=>[...grid.querySelectorAll('col')].map(col=>col.style.width))).toEqual([['5ch','11.5ch','22ch'],['11.5ch','22ch']])
 expect([...grids[0].querySelectorAll('th[scope=col]')].map(header=>header.textContent)).toEqual(['A','D'])
 expect([...grids[0].querySelectorAll('th[scope=row]')].map(header=>header.textContent)).toEqual(['13'])
 expect(host.textContent).not.toContain('Page 4')
 expect(host.textContent).not.toContain('Page 2')
})

test.each([[false,false],[false,true],[true,false]])('chart sheets read indexed caches from internal relationships (external %s, 1904 dates %s)',async(external,date1904)=>{
 const zip=new JSZip(),ns='http://purl.oclc.org/ooxml/spreadsheetml/main',rel='http://purl.oclc.org/ooxml/officeDocument/relationships'
 const relFile=(entries:string)=>`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`
 zip.file('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="趋势" r:id="tab"/></sheets></workbook>`)
 zip.file('xl/_rels/workbook.xml.rels',relFile(`<Relationship Id="tab" Type="${rel}/chartsheet" Target="xl/chartsheets/tab.xml"/>`))
 zip.file('xl/chartsheets/tab.xml',`<chartsheet xmlns="${ns}" xmlns:r="${rel}"><drawing r:id="graphic"/></chartsheet>`)
 zip.file('xl/chartsheets/_rels/tab.xml.rels',relFile(`<Relationship Id="graphic" Type="${rel}/drawing" Target="../drawings/frame.xml"/>`))
 const chart='http://purl.oclc.org/ooxml/drawingml/chart'
 zip.file('xl/drawings/frame.xml',`<wsDr xmlns="http://purl.oclc.org/ooxml/drawingml/spreadsheetDrawing" xmlns:c="${chart}" xmlns:r="${rel}"><c:chart r:id="trend"/></wsDr>`)
 zip.file('xl/drawings/_rels/frame.xml.rels',relFile(`<Relationship Id="trend" Type="${rel}/chart" Target="../charts/trend.xml" ${external?'TargetMode="External"':''}/>`))
 zip.file('xl/charts/trend.xml',`<q:chartSpace xmlns:q="${chart}" xmlns:d="http://purl.oclc.org/ooxml/drawingml/main">${date1904?'<q:date1904/>':''}<q:chart><q:title><q:tx><q:rich><d:p><d:r><d:t>销量</d:t></d:r></d:p></q:rich></q:tx></q:title><q:plotArea><q:lineChart><q:ser>
 <q:tx><q:strRef><q:strCache><q:pt idx="0"><q:v>甲</q:v></q:pt></q:strCache></q:strRef></q:tx>
 <q:cat><q:strLit><q:pt idx="3"><q:v>四月</q:v></q:pt><q:pt idx="1"><q:v>二月</q:v></q:pt></q:strLit></q:cat>
 <q:val><q:numRef><q:f>Private!A1</q:f><q:numCache><q:pt idx="3"><q:v>42</q:v></q:pt></q:numCache></q:numRef></q:val>
 </q:ser><q:ser><q:tx><q:v>乙</q:v></q:tx>
 <q:cat><q:multiLvlStrRef><q:f>Private!B1:C4</q:f><q:multiLvlStrCache><q:ptCount val="4"/>
 <q:lvl><q:pt idx="2"><q:v>Q1</q:v></q:pt><q:pt idx="0"><q:v>Q3</q:v></q:pt><q:pt idx="1"><q:v>Q4</q:v></q:pt></q:lvl>
 <q:lvl><q:pt idx="2"><q:v>2026</q:v></q:pt><q:pt idx="0"><q:v>2025</q:v></q:pt></q:lvl>
 </q:multiLvlStrCache></q:multiLvlStrRef></q:cat><q:val><q:numLit><q:pt idx="3"><q:v>17</q:v></q:pt></q:numLit></q:val>
 </q:ser><q:ser><q:tx><q:v>Rate</q:v></q:tx><q:cat><q:numLit><q:formatCode>yyyy-mm-dd</q:formatCode><q:pt idx="0"><q:v>${date1904?43889:45351}</q:v></q:pt></q:numLit></q:cat>
 <q:val><q:numRef><q:numCache><q:formatCode>0.00%</q:formatCode><q:pt idx="0"><q:v>0.125</q:v></q:pt><q:pt idx="1" formatCode="0.0"><q:v>2</q:v></q:pt><q:pt idx="2"><q:v>#N/A</q:v></q:pt></q:numCache></q:numRef></q:val>
 </q:ser></q:lineChart></q:plotArea></q:chart></q:chartSpace>`)
 const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.textContent).toContain('趋势'))
 if(external){
  expect(host.textContent).toContain('此图表工作表没有可预览的缓存数据。')
  expect(host.querySelector('table')).toBeNull()
 }else{
  expect(host.querySelector('caption')?.textContent).toBe('销量')
  expect([...host.querySelectorAll('tbody td')].map(cell=>cell.textContent)).toEqual(['甲','二月','','甲','四月','42','乙','2025 / Q3','','乙','2025 / Q4','','乙','2026 / Q1','','乙','2026 / 4','17','Rate','2024-02-29','12.50%','Rate','2','2.0','Rate','3','#N/A'])
 }
 expect(host.textContent).not.toContain('Private!')
 expect(fetch).toHaveBeenCalledTimes(1)
})

test('hidden rows and columns do not consume the visible preview window',async()=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml',`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetFormatPr zeroHeight="1"/><cols><col min="1" max="200" hidden="true"/></cols><sheetData>${'<row/>'.repeat(200)}<row hidden="0"><c r="GS201"><v>visible</v></c></row></sheetData><mergeCells><mergeCell ref="GS201:GS299"/></mergeCells></worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect(host.querySelector('th[scope=col]')?.textContent).toBe('GS')
 expect(host.querySelector('th[scope=row]')?.textContent).toBe('201')
 expect(host.querySelector('td')?.textContent).toBe('visible')
 expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
})

test.each([
 ['http://schemas.openxmlformats.org/presentationml/2006/main','http://schemas.openxmlformats.org/drawingml/2006/main'],
 ['http://purl.oclc.org/ooxml/presentationml/main','http://purl.oclc.org/ooxml/drawingml/main'],
])('slide previews preserve paragraphs, fields and soft breaks (%s)',async(presentation,drawing)=>{
 const zip=new JSZip()
 zip.file('ppt/slides/slide1.xml',`<p:sld xmlns:p="${presentation}" xmlns:d="${drawing}" xmlns:e="urn:extension"><p:cSld name="季度预算"><p:spTree>
  <p:sp><p:txBody><d:p><d:r><d:t>预算 </d:t></d:r><d:r><d:rPr b="1"/><d:t>Q4</d:t></d:r><d:br/><d:fld><d:t>2026</d:t></d:fld><e:r><d:t>hidden</d:t></e:r></d:p><d:p/></p:txBody></p:sp>
  <p:graphicFrame><d:graphic><d:graphicData><d:tbl><d:tr><d:tc><d:txBody><d:p><d:r><d:t>合计</d:t></d:r></d:p></d:txBody></d:tc></d:tr></d:tbl></d:graphicData></d:graphic></p:graphicFrame>
 </p:spTree></p:cSld></p:sld>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata(),undefined,'pptx')
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect(host.textContent).toContain('季度预算')
 expect([...host.querySelectorAll('td')].map(cell=>cell.textContent)).toEqual(['预算 Q4\n2026','','合计'])
 expect(host.querySelector('th')).toBeNull()
})

test.each(['http://schemas.openxmlformats.org/spreadsheetml/2006/main','http://purl.oclc.org/ooxml/spreadsheetml/main'])('preview decodes displayed text in shared, inline and cached cells (%s)',async namespace=>{
 const zip=new JSZip()
 const rich='<s:r><s:t>  北京 </s:t></s:r><s:r><s:t xml:space="preserve"> 市 </s:t></s:r><s:rPh sb="0" eb="2"><s:t>běijīng</s:t></s:rPh><e:r><s:t>extension</s:t></e:r>'
 zip.file('xl/sharedStrings.xml',`<s:sst xmlns:s="${namespace}" xmlns:e="urn:extension"><s:si/><e:ext><s:si><s:t>nested</s:t></s:si></e:ext><s:si>${rich}</s:si></s:sst>`)
 zip.file('xl/worksheets/sheet1.xml',`<s:worksheet xmlns:s="${namespace}" xmlns:e="urn:extension"><s:sheetData><s:row>
  <s:c t="s"><s:v>1</s:v></s:c><s:c t="inlineStr"><s:is>${rich}</s:is></s:c>
  <s:c t="str"><s:f>demo()</s:f><s:v>Line_x000D_Two &amp;amp; _x005F_x0041_</s:v></s:c>
  <s:c t="b"><s:v>1</s:v></s:c><s:c t="b"><s:v>false</s:v></s:c>
 </s:row></s:sheetData></s:worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect([...host.querySelectorAll('tbody td')].map(cell=>cell.textContent)).toEqual(['北京 市 ','北京 市 ','Line\nTwo &amp; _x0041_','TRUE','FALSE'])
})

test.each([false,true])('previews workbook number formats on stored values (1904 dates: %s)',async date1904=>{
 const zip=new JSZip()
 const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main',rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 zip.file('xl/workbook.xml',`<workbook xmlns="${ns}" xmlns:r="${rel}"><workbookPr date1904="${date1904}"/><sheets><sheet name="Ledger" r:id="sheet"/></sheets></workbook>`)
 zip.file('xl/_rels/workbook.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="sheet" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="style" Type="${rel}/styles" Target="formats/ledger.xml"/><Relationship Id="str" Type="${rel}/sharedStrings" Target="strings/ledger.xml"/></Relationships>`)
 zip.file('xl/strings/ledger.xml',`<sst xmlns="${ns}"><si><t>007</t></si></sst>`)
 zip.file('xl/formats/ledger.xml',`<styleSheet xmlns="${ns}"><numFmts><numFmt numFmtId="164" formatCode="000000"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf/><xf numFmtId="10"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="46"/></cellXfs></styleSheet>`)
 zip.file('xl/worksheets/sheet1.xml',`<worksheet xmlns="${ns}"><sheetData><row><c s="1"><f>1/2</f><v>0.125</v></c><c s="2"><v>27</v></c><c s="3"><v>${date1904?43889:45351}</v></c><c s="4"><v>1.5</v></c><c s="2"/><c t="str" s="2"><v>0007</v></c><c s="1" t="e"><v>#N/A</v></c><c t="s" s="2"><v>0</v></c></row></sheetData></worksheet>`)
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('table')).not.toBeNull())
 expect([...host.querySelectorAll('tbody td')].map(cell=>cell.textContent)).toEqual(['12.50%','000027','2024-02-29','36:00:00','','0007','#N/A','007'])
})

test('merged worksheet cells span visible rows and columns without shifting adjacent values',async()=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="3" max="3" hidden="1"/></cols><sheetData><row r="1"><c r="B1" t="str"><v>Revenue</v></c></row><row r="2" hidden="1"><c r="F2" t="str"><v>hidden anchor</v></c></row><row r="3"><c r="E3"><v>42</v></c><c r="F3" t="str"><v>covered value</v></c></row></sheetData><mergeCells><mergeCell ref="B1:D3"/><mergeCell ref="F2:G3"/></mergeCells></worksheet>')
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('tbody')).not.toBeNull())
 const [first,last]=host.querySelectorAll('tbody tr')
 const anchor=first.querySelectorAll('td')[1]
 expect([anchor.textContent,anchor.colSpan,anchor.rowSpan]).toEqual(['Revenue',2,2])
 expect([...last.querySelectorAll('td')].map(cell=>cell.textContent)).toEqual(['','42',''])
 expect(last.querySelectorAll('td')[2].colSpan).toBe(2)
 expect(host.textContent).not.toContain('hidden anchor')
 expect([...host.querySelectorAll('th[scope=col]')].map(cell=>cell.textContent)).toEqual(['A','B','D','E','F','G'])
})

test('a merged title spans unstored worksheet rows within the visible preview window',async()=>{
 const zip=new JSZip()
 zip.file('xl/worksheets/sheet1.xml','<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="5"><c r="A5" t="str"><v>Summary</v></c></row><row r="7" hidden="1"/><row r="12"><c r="C12"><v>12</v></c></row></sheetData><mergeCells><mergeCell ref="A5:B9"/><mergeCell ref="D20:D1048576"/></mergeCells></worksheet>')
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata())
 await vi.waitFor(()=>expect(host.querySelector('tbody')).not.toBeNull())
 const rows=[...host.querySelectorAll('tbody tr')]
 expect(rows).toHaveLength(200)
 expect(rows.slice(0,6).map(row=>row.querySelector('th')?.textContent)).toEqual(['5','6','8','9','12','20'])
 expect(rows[0].querySelector('td')?.rowSpan).toBe(4)
 expect(rows[4].querySelectorAll('td')[2].textContent).toBe('12')
 expect(rows[5].querySelectorAll('td')[3].rowSpan).toBe(195)
})

test('Word preview resolves paragraph alignment and table order in bidirectional documents',async()=>{
 const zip=new JSZip()
 const paragraph=(props:string,text:string)=>`<w:p><w:pPr>${props}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
 const cells=['ألف','Revenue 2026'].map(text=>'<w:tc>'+paragraph('',text)+'</w:tc>').join('')
 zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
  paragraph('<w:bidi/><w:jc w:val="left"/>','2026 إجمالي')+paragraph('<w:bidi/><w:jc w:val="end"/>','المبيعات')+
  paragraph('<w:bidi w:val="0"/><w:jc w:val="right"/>','Revenue')+
  paragraph('<w:jc w:val="distribute"/>','分散对齐')+
  '<w:tbl><w:tblPr><w:bidiVisual/></w:tblPr><w:tr>'+cells+'</w:tr></w:tbl></w:body></w:document>')
 vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(await zip.generateAsync({type:'uint8array'})))
 await mount(async()=>metadata(),undefined,'docx')
 await vi.waitFor(()=>expect(host.querySelector('article table')).not.toBeNull())
 const paragraphs=[...host.querySelectorAll<HTMLParagraphElement>('article > p')]
 expect(paragraphs.map(p=>[p.dir,p.style.textAlign])).toEqual([['rtl','right'],['rtl','left'],['ltr','right'],['auto','justify']])
 expect(paragraphs[3].style.textAlignLast).toBe('justify')
 expect(host.querySelector('article table')?.getAttribute('dir')).toBe('rtl')
 expect([...host.querySelectorAll<HTMLParagraphElement>('td p')].map(p=>p.dir)).toEqual(['auto','auto'])
})
