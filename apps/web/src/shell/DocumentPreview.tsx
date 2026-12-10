import {useEffect,useRef,useState} from 'react'
import {Button,Card} from 'antd'
import {booleanCellValue,normalizeCellText,normalViewZoom,sharedStringAt} from '../../../../packages/xlsx-gateway/src/gateway/xlsx-worksheet-xml'
import JSZip from 'jszip'
import {wordPreview} from './word-preview'
import {readCellNumberFormatCodes} from '../../../../packages/xlsx-gateway/src/gateway/xlsx-style-read'
import {relsPathFor,resolveRelTarget} from '../../../../packages/xlsx-gateway/src/gateway/xlsx-drawing-add'
import {resolveWorkbookSheetTarget,workbookPartPath} from '../../../../packages/xlsx-gateway/src/gateway/xlsx-workbook-parts'
import {formatWorkbookNumber} from '../../../../packages/xlsx-gateway/src/shared/format-workbook-number'
import {finiteDecimalCellValue} from '../../../../packages/xlsx-gateway/src/shared/decimal-cell-value'
import {MAX_GRID_COLUMNS,MAX_GRID_ROWS} from '../../../../packages/xlsx-gateway/src/shared/grid-bounds'
import {offsetFormulaRefs} from '../../../../packages/xlsx-gateway/src/domain/formula-references'
import {columnLabel,parseAddress,parseRange} from '../../../../packages/xlsx-gateway/src/domain/cell-address'
import type {SettingsRequest} from '../../../../packages/browser-host/src/preferences'
import {CitedRevisionChanged} from '../../../../packages/browser-host/src/session-files'
import {DocumentLoading} from '../editors/DocumentLoading'
import {DocumentNotifications} from '../editors/document-notifications'

async function previewBytes(endpoint:string,limit:number,signal?:AbortSignal){
 const response=await fetch(endpoint,{credentials:'same-origin',signal,redirect:'error'})
 if(!response.ok){await response.body?.cancel();throw Error('文件读取失败。')}
 if(Number(response.headers.get('content-length'))>limit){await response.body?.cancel();throw Error('文件超过预览大小限制。')}
 const reader=response.body?.getReader();if(!reader)throw Error('文件内容不可读取。')
 const chunks:Uint8Array[]=[];let size=0
 while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();throw Error('文件超过预览大小限制。')}chunks.push(value)}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}
 return bytes
}

// XML prefixes are aliases. Accept the two OOXML namespace families, never a
// same-local-name element or relationship attribute from an unrelated namespace.
const previewNamespaces = {
 spreadsheet: ['http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://purl.oclc.org/ooxml/spreadsheetml/main'],
 presentation: ['http://schemas.openxmlformats.org/presentationml/2006/main', 'http://purl.oclc.org/ooxml/presentationml/main'],
 chart: ['http://schemas.openxmlformats.org/drawingml/2006/chart','http://purl.oclc.org/ooxml/drawingml/chart'],
 drawing: ['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main'],
 relationships: ['http://schemas.openxmlformats.org/package/2006/relationships'],
 relationshipIds: ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'],
}
function previewElements(node: Document | Element, family: keyof typeof previewNamespaces, localName: string) {
 return [...node.getElementsByTagNameNS('*', localName)].filter(element => previewNamespaces[family].includes(element.namespaceURI ?? ''))
}

function directChildren(parent:Element,name:string){
 return Array.from(parent.children).filter(child=>child.namespaceURI===parent.namespaceURI&&child.localName===name)
}

type ColumnWidth={chars:number;padding:number}
function validColumnWidth(raw:string|null|undefined){
 const value=finiteDecimalCellValue(raw??'')
 return value!==undefined&&value!==null&&value>=0&&value<=255?value:undefined
}
function columnSize({chars,padding}:ColumnWidth){
 return padding?`calc(${chars}ch + ${padding}px)`:`${chars}ch`
}

function previewColumns(worksheet:Element){
 const format=directChildren(worksheet,'sheetFormatPr')[0]
 const defaultWidth=validColumnWidth(format?.getAttribute('defaultColWidth'))
 const baseWidth=validColumnWidth(format?.getAttribute('baseColWidth'))
 const fallback={chars:defaultWidth??baseWidth??8,padding:defaultWidth===undefined?5:0}
 const overrides:{first:number;last:number;width:number}[]=[]
 const ranges=new Map<number,number>()
 for(const group of directChildren(worksheet,'cols')){
  for(const col of directChildren(group,'col')){
   const first=Number(col.getAttribute('min')),last=Number(col.getAttribute('max'))
   if(!Number.isInteger(first)||!Number.isInteger(last)||first<1||last<first)continue
   const width=validColumnWidth(col.getAttribute('width'))
   if(width!==undefined)overrides.push({first:first-1,last:last-1,width})
   if(booleanCellValue(col.getAttribute('hidden')??'')!==true)continue
   ranges.set(first-1,(ranges.get(first-1)??0)+1)
   ranges.set(last,(ranges.get(last)??0)-1)
  }
 }
 const columns:number[]=[]
 let hidden=0
 for(let column=0;column<MAX_GRID_COLUMNS&&columns.length<200;column++){
  hidden+=ranges.get(column)??0
  if(!hidden)columns.push(column)
 }
 const widths=columns.map(()=>fallback)
 for(const {first,last,width} of overrides){
  for(let index=0;index<columns.length&&columns[index]<=last;index++){
   if(columns[index]>=first)widths[index]={chars:width,padding:0}
  }
 }
 return {columns,widths}
}

function worksheetString(container:Element){
 let value=''
 for(const part of container.children){
  if(part.namespaceURI!==container.namespaceURI)continue
  const text=part.localName==='r'?directChildren(part,'t')[0]:part.localName==='t'?part:undefined
  if(text)value+=normalizeCellText(text.textContent??'',text.getAttributeNS('http://www.w3.org/XML/1998/namespace','space')==='preserve')
 }
 return value
}

function displayedNumber(value:string,pattern:string|null|undefined,date1904:boolean){
 if(!pattern||pattern==='General')return value
 const number=finiteDecimalCellValue(value)
 return number===null?value:formatWorkbookNumber(number,pattern,date1904)
}

function previewCellValue(cell:Element,shared:string[],formats:(string|undefined)[],date1904:boolean){
 const value=directChildren(cell,'v')[0]?.textContent??''
 switch(cell.getAttribute('t')){
  case 's':return sharedStringAt(shared,value)??''
  case 'inlineStr':{
   const inline=directChildren(cell,'is')[0]
   return inline?worksheetString(inline):''
  }
  case 'str':return normalizeCellText(value)
  case 'b':{
   const boolean=booleanCellValue(value)
   return boolean===null?'':boolean?'TRUE':'FALSE'
  }
  case null:
  case 'n':{
   const pattern=sharedStringAt(formats,cell.getAttribute('s')??'0')
   return displayedNumber(value,pattern,date1904)
  }
  default:return value
 }
}

type PreviewRow={number?:number;values:string[];spans?:Map<number,{colSpan:number;rowSpan:number}|null>}
function applyWorksheetMerges(worksheet:Element,rows:PreviewRow[],columns:number[],hiddenRows:Set<number>,defaultHidden:boolean,budget:number){
 const group=directChildren(worksheet,'mergeCells')[0]
 if(!group)return 0
 const merges=directChildren(group,'mergeCell')
 if(merges.length>budget)throw Error('合并单元格数量超过预览限制。')
 const ranges=merges.map(merge=>parseRange(merge.getAttribute('ref')??''))
 if(!defaultHidden){
  const byNumber=new Map(rows.map(row=>[row.number!,row]))
  const limit=rows.length===200?rows[199].number!:MAX_GRID_ROWS
  let nextRow=1,added=0
  for(const range of [...ranges].sort((a,b)=>a.startRow-b.startRow)){
   if(added===200||range.startRow>=limit)break
   if(!columns.some(column=>column>=range.startColumn&&column<=range.endColumn))continue
   nextRow=Math.max(nextRow,range.startRow+1)
   while(nextRow<=range.endRow+1&&nextRow<=limit&&added<200){
    if(!byNumber.has(nextRow)&&!hiddenRows.has(nextRow)){
     byNumber.set(nextRow,{number:nextRow,values:[]})
     added++
    }
    nextRow++
   }
  }
  if(added)rows.splice(0,rows.length,...[...byNumber.values()].sort((a,b)=>a.number!-b.number!).slice(0,200))
 }
 let used=merges.length
 for(const range of ranges){
  const visibleRows=rows.filter(row=>row.number!==undefined&&row.number>range.startRow&&row.number<=range.endRow+1)
  const first=columns.findIndex(column=>column>=range.startColumn)
  if(!visibleRows.length||first<0||columns[first]>range.endColumn)continue
  let end=first+1
  while(end<columns.length&&columns[end]<=range.endColumn)end++
  used+=visibleRows.reduce((count,row)=>count+end-first+Math.max(0,end-row.values.length),0)
  if(used>budget)throw Error('合并单元格数量超过预览限制。')
  for(const row of visibleRows){
   row.spans??=new Map()
   while(row.values.length<end)row.values.push('')
   for(let column=first;column<end;column++){
    if(row.spans.has(column))throw Error('工作表合并区域重叠。')
    row.spans.set(column,null)
   }
  }
  const anchor=visibleRows[0]
  if(anchor.number!==range.startRow+1||columns[first]!==range.startColumn)anchor.values[first]=''
  anchor.spans!.set(first,{colSpan:end-first,rowSpan:visibleRows.length})
 }
 return used
}
type PreviewPage={name:string;rows:PreviewRow[];word?:ReturnType<typeof wordPreview>;columns?:number[];widths?:ColumnWidth[];zoomScale?:number;direction?:'rtl'|'ltr';showGridLines?:boolean;showRowColHeaders?:boolean;headers?:string[];caption?:string;notice?:string}
function indexedPoints(cache:Element,date1904=false){
 const numeric=cache.localName==='numCache'||cache.localName==='numLit'
 const cacheFormat=numeric?directChildren(cache,'formatCode')[0]?.textContent:undefined
 const points=new Map<number,string>()
 for(const point of directChildren(cache,'pt')){
  const index=point.getAttribute('idx'),value=directChildren(point,'v')[0]
  if(index===null||!/^\d+$/.test(index)||Number(index)>=200||!value)continue
  const text=value.textContent??''
  points.set(Number(index),numeric?displayedNumber(text,point.getAttribute('formatCode')??cacheFormat,date1904):text)
 }
 return points
}

function cachedPoints(container:Element|undefined,date1904=false){
 for(const source of container?.children??[]){
  if(source.namespaceURI!==container?.namespaceURI)continue
  const cache=source.localName==='numRef'?directChildren(source,'numCache')[0]:
   source.localName==='strRef'?directChildren(source,'strCache')[0]:
   ['strLit','numLit'].includes(source.localName)?source:undefined
  if(cache)return indexedPoints(cache,date1904)
 }
 return new Map<number,string>()
}

function categoryPoints(container:Element|undefined,values:Map<number,string>,date1904:boolean){
 const ref=container&&directChildren(container,'multiLvlStrRef')[0]
 const cache=ref&&directChildren(ref,'multiLvlStrCache')[0]
 if(!cache)return cachedPoints(container,date1904)
 // The first level holds the tick labels; the next holds the group starts.
 const [detail,outer]=directChildren(cache,'lvl')
 const labels=detail?indexedPoints(detail):new Map<number,string>()
 if(!outer)return labels
 const starts=indexedPoints(outer)
 const count=directChildren(cache,'ptCount')[0]?.getAttribute('val')
 const limit=count&&/^\d+$/.test(count)?Math.min(Number(count),200):200
 let group='',length=0
 for(let index=0;index<limit;index++){
  group=starts.get(index)??group
  if(!group||(!labels.has(index)&&!values.has(index)))continue
  const label=group+' / '+(labels.get(index)??String(index+1))
  length+=label.length
  if(length>1024*1024)throw Error('图表标签超过预览限制。')
  labels.set(index,label)
 }
 return labels
}

function chartPreview(name:string,chart:Document|null):PreviewPage{
 const rows:PreviewRow[]=[]
 const chartRoot=chart&&previewElements(chart,'chart','chart')[0]
 const dateFlag=chartRoot?.parentElement&&directChildren(chartRoot.parentElement,'date1904')[0]
 const date1904=!!dateFlag&&booleanCellValue(dateFlag.getAttribute('val')??'1')===true
 const title=chartRoot&&directChildren(chartRoot,'title')[0]
 const caption=title&&(previewElements(title,'drawing','t').map(text=>text.textContent).join('')||previewElements(title,'chart','v')[0]?.textContent)
 const plot=chartRoot&&directChildren(chartRoot,'plotArea')[0]
 let seriesCount=0
 plots:for(const kind of plot?.children??[]){
  if(kind.namespaceURI!==plot?.namespaceURI||!kind.localName.endsWith('Chart'))continue
  for(const series of directChildren(kind,'ser')){
   const tx=directChildren(series,'tx')[0]
   const label=(tx&&directChildren(tx,'v')[0]?.textContent)||cachedPoints(tx).get(0)||`系列 ${seriesCount+1}`
   seriesCount++
   const values=cachedPoints(directChildren(series,'val')[0]??directChildren(series,'yVal')[0],date1904)
   const categories=categoryPoints(directChildren(series,'cat')[0]??directChildren(series,'xVal')[0],values,date1904)
   const indexes=[...new Set([...categories.keys(),...values.keys()])].sort((a,b)=>a-b)
   for(const index of indexes){
    rows.push({values:[label,categories.get(index)??String(index+1),values.get(index)??'']})
    if(rows.length===200)break plots
   }
  }
 }
 return {name,rows,...(caption?{caption}:{}),...(rows.length?{headers:['系列','类别','值']}:{notice:'此图表工作表没有可预览的缓存数据。'})}
}
type Metadata={file:{fileId:string;revision:string};downloadEndpoint:string}
export function resolvePreviewContentUrl(fileId:string,metadata:Metadata){
 const revision=metadata?.file?.revision
 const expected=`/api/v1/files/${encodeURIComponent(fileId)}/content?revision=${encodeURIComponent(revision)}`
 if(metadata?.file?.fileId!==fileId||typeof revision!=='string'||!revision||metadata.downloadEndpoint!==expected)throw Error('文件版本地址无效。')
 return expected
}
export async function parseOfficePreview(bytes:Uint8Array,format:'docx'|'xlsx'|'pptx'):Promise<PreviewPage[]>{
 if(bytes.byteLength>16*1024*1024)throw Error('预览文件超过限制，请下载原件。')
 const zip=await JSZip.loadAsync(bytes),entries=Object.values(zip.files)
 if(entries.length>512)throw Error('文档条目过多，请下载原件。')
 let size=0
 for(const entry of entries){const declared=(entry as unknown as {_data?:{uncompressedSize?:number}})._data?.uncompressedSize??0;size+=declared;if(declared>8*1024*1024||size>32*1024*1024)throw Error('文档解压大小超过预览限制。')}
 async function xmlText(path:string){
  const file=zip.file(path)
  if(!file)return null
  const content=await file.async('uint8array')
  if(content.byteLength>8*1024*1024)throw Error('文档内容超过预览限制。')
  const source=new TextDecoder().decode(content)
  if(/<!DOCTYPE|<!ENTITY/i.test(source))throw Error('文档 XML 不支持。')
  return source
 }
 function parseXml(source:string|null){
  if(source===null)return null
  const document=new DOMParser().parseFromString(source,'application/xml')
  if(document.getElementsByTagName('parsererror').length)throw Error('文档 XML 无效。')
  return document
 }
 async function xml(path:string){return parseXml(await xmlText(path))}
 if(format==='docx'){
  const rels=await xml('_rels/.rels')
  let path='word/document.xml'
  if(rels){
   const main=previewElements(rels,'relationships','Relationship').find(item=>previewNamespaces.relationshipIds.some(ns=>item.getAttribute('Type')===ns+'/officeDocument'))
   const target=main?.getAttribute('Target')
   if(!target||main?.getAttribute('TargetMode')==='External')throw Error('Word 正文索引无效。')
   path=resolveRelTarget('',target)
  }
  return [{name:'正文',rows:[],word:wordPreview(await xml(path))}]
 }
 async function relatedPart(source:string,node:Element|undefined,kind:'drawing'|'chart'){
  if(!node)return null
  const id=previewNamespaces.relationshipIds.map(ns=>node.getAttributeNS(ns,'id')).find(Boolean)
  if(!id)return null
  const rels=await xml(relsPathFor(source))
  const rel=rels&&previewElements(rels,'relationships','Relationship').find(item=>item.getAttribute('Id')===id)
  if(!rel||rel.getAttribute('TargetMode')==='External'||!previewNamespaces.relationshipIds.some(ns=>rel.getAttribute('Type')===ns+'/'+kind))return null
  const path=resolveRelTarget(source,rel.getAttribute('Target')??'')
  return {path,doc:await xml(path)}
 }
 const pages:PreviewPage[]=[]
 let paths=entries.filter(entry=>!entry.dir&&(format==='xlsx'?/^xl\/worksheets\/sheet\d+\.xml$/:/^ppt\/slides\/slide\d+\.xml$/).test(entry.name)).sort((a,b)=>Number(a.name.match(/\d+/)?.[0])-Number(b.name.match(/\d+/)?.[0])).map(entry=>({path:entry.name,name:''}))
 const base=format==='xlsx'?'xl':'ppt',indexPath=format==='xlsx'?'workbook':'presentation'
 const index=await xml(`${base}/${indexPath}.xml`),relsXml=await xmlText(`${base}/_rels/${indexPath}.xml.rels`)
 const relationships=parseXml(relsXml)
 const workbook=index?.documentElement
 if(index){
  if(!relationships)throw Error('文档页索引缺失，请下载原件。')
  const sheets=format==='xlsx'&&workbook?.localName==='workbook'&&previewNamespaces.spreadsheet.includes(workbook.namespaceURI??'')
   ?directChildren(workbook,'sheets')[0]:undefined
  const nodes=format==='pptx'?previewElements(index,'presentation','sldId'):sheets?directChildren(sheets,'sheet'):[]
  if(nodes.length>100)throw Error('文档页数超过预览限制。')
  const visibleNodes=format==='xlsx'?nodes.filter(node=>!['hidden','veryHidden'].includes(node.getAttribute('state')??'')):nodes
  paths=visibleNodes.map(node=>{
   const id=previewNamespaces.relationshipIds.map(namespace=>node.getAttributeNS(namespace,'id')).find(value=>value!==null)
   const relationship=previewElements(relationships,'relationships','Relationship').find(item=>item.getAttribute('Id')===id)
   const target=relationship?.getAttribute('Target')??''
   const path=format==='xlsx'&&target?resolveWorkbookSheetTarget(target):target.startsWith(`/${base}/`)?target.slice(1):`${base}/${target.replace(/^\.\//,'')}`
   const isChartSheet=format==='xlsx'&&previewNamespaces.relationshipIds.some(ns=>relationship?.getAttribute('Type')===ns+'/chartsheet')
   const allowed=isChartSheet?/^xl\/chartsheets\/[^/]+\.xml$/:format==='xlsx'?/^xl\/worksheets\/[^/]+\.xml$/:/^ppt\/slides\/[^/]+\.xml$/
   if(relationship?.getAttribute('TargetMode')==='External'||!allowed.test(path)||!zip.file(path))throw Error('文档页索引无效，请下载原件。')
   return {path,name:format==='xlsx'?node.getAttribute('name')??'':''}
  })
 }
 if(paths.length>100)throw Error('文档页数超过预览限制。')
 const styles=format==='xlsx'?await xmlText(workbookPartPath(relsXml??'','styles')):null
 const formats=styles?readCellNumberFormatCodes(styles):[]
 const date1904=format==='xlsx'&&workbook?.localName==='workbook'&&previewNamespaces.spreadsheet.includes(workbook.namespaceURI??'')&&
  booleanCellValue(directChildren(workbook,'workbookPr')[0]?.getAttribute('date1904')??'')===true
 const strings=format==='xlsx'?await xml(workbookPartPath(relsXml??'','sharedStrings')):null
 const table=strings?.documentElement
 const shared=table?.localName==='sst'&&previewNamespaces.spreadsheet.includes(table.namespaceURI??'')?directChildren(table,'si').map(worksheetString):[]
 let expandedFormulaCharacters=0
 let mergeBudget=60000
 let cells=0
 for(const path of paths){const doc=await xml(path.path);if(!doc)continue
  if(format==='xlsx'&&path.path.startsWith('xl/chartsheets/')){
   const drawing=await relatedPart(path.path,directChildren(doc.documentElement,'drawing')[0],'drawing')
   const ref=drawing?.doc&&previewElements(drawing.doc,'chart','chart')[0]
   const chart=drawing&&ref?await relatedPart(drawing.path,ref,'chart'):null
   const page=chartPreview(path.name||`图表工作表 ${pages.length+1}`,chart?.doc??null)
   cells+=page.rows.length*3
   if(cells>20000)throw Error('单元格数量超过预览限制。')
   pages.push(page)
   continue
  }
  const rows:PreviewRow[]=[]
  let columns:number[]|undefined
  let widths:ColumnWidth[]|undefined
  let zoomScale:number|undefined
  let showGridLines=true,showRowColHeaders=true
  let direction:'rtl'|'ltr'|undefined
  if(format==='xlsx'){
   const worksheet=doc.documentElement
   const views=directChildren(worksheet,'sheetViews')[0]
   const sheetViews=views?directChildren(views,'sheetView'):[]
   const view=sheetViews.find(view=>view.getAttribute('workbookViewId')==='0')??sheetViews[0]
   zoomScale=normalViewZoom(view?.getAttribute('view'),view?.getAttribute('zoomScale'),view?.getAttribute('zoomScaleNormal'))
   showGridLines=booleanCellValue(view?.getAttribute('showGridLines')??'')!==false
   showRowColHeaders=booleanCellValue(view?.getAttribute('showRowColHeaders')??'')!==false
   direction=booleanCellValue(view?.getAttribute('rightToLeft')??'')===true?'rtl':'ltr'
   const layout=previewColumns(worksheet)
   columns=layout.columns
   widths=layout.widths
   const showFormulas=booleanCellValue(view?.getAttribute('showFormulas')??'')===true
   const masters=new Map<string,{text:string;row:number;column:number}>()
   const followers:{group:string;row:number;column:number;values:string[];position:number}[]=[]
   const positions=new Map(columns.map((column,index)=>[column,index]))
   const defaultHidden=booleanCellValue(directChildren(worksheet,'sheetFormatPr')[0]?.getAttribute('zeroHeight')??'')===true
   const data=directChildren(worksheet,'sheetData')[0]
   const hiddenRows=new Set<number>()
   let previousRow=0
   for(const row of data&&previewNamespaces.spreadsheet.includes(worksheet.namespaceURI??'')?directChildren(data,'row'):[]){
    if(rows.length===200)break
    const values:string[]=[]
    const rowCells=directChildren(row,'c')
    const firstRef=row.hasAttribute('r')?null:rowCells.find(cell=>cell.hasAttribute('r'))?.getAttribute('r')
    const rowNumber=row.hasAttribute('r')?Number(row.getAttribute('r')):firstRef?parseAddress(firstRef).row+1:previousRow+1
    const rowHidden=booleanCellValue(row.getAttribute('hidden')??'')??defaultHidden
    let nextColumn=0
    for(const cell of rowCells){
     if(++cells>20000)throw Error('单元格数量超过预览限制。')
     const ref=cell.getAttribute('r')
     const address=ref?parseAddress(ref):undefined
     if(address&&address.row+1!==rowNumber)throw Error('单元格行号与工作表不一致。')
     const index=address?.column??nextColumn
     nextColumn=index+1
     const position=positions.get(index)
     const formula=showFormulas?directChildren(cell,'f')[0]:undefined
     const expression=formula?.textContent
     const group=formula?.getAttribute('t')==='shared'?formula.getAttribute('si'):null
     if(group!==null&&expression)masters.set(group,{text:expression,row:rowNumber,column:index})
     if(rowHidden||position===undefined)continue
     if(group!==null&&!expression)followers.push({group,row:rowNumber,column:index,values,position})
     while(values.length<position)values.push('')
     values[position]=expression?'='+expression:previewCellValue(cell,shared,formats,date1904)
    }
    if(!Number.isInteger(rowNumber)||rowNumber<1||rowNumber>MAX_GRID_ROWS)throw Error('工作表行号无效。')
    previousRow=rowNumber
    if(rowHidden)hiddenRows.add(rowNumber)
    else rows.push({number:rowNumber,values})
   }
   for(const follower of followers){
    const master=masters.get(follower.group)
    if(!master)continue
    const expression=offsetFormulaRefs(master.text,follower.row-master.row,follower.column-master.column)
    expandedFormulaCharacters+=expression.length
    if(expandedFormulaCharacters>8*1024*1024)throw Error('共享公式文本超过预览限制。')
    follower.values[follower.position]='='+expression
   }
   mergeBudget-=applyWorksheetMerges(worksheet,rows,columns,hiddenRows,defaultHidden,mergeBudget)
  }
  else for(const paragraph of previewElements(doc,'drawing','p')){
   const body=paragraph.parentElement
   if(body?.localName!=='txBody'||!(previewNamespaces.presentation.includes(body.namespaceURI??'')||body.namespaceURI===paragraph.namespaceURI))continue
   const parts:string[]=[]
   for(const run of paragraph.children){
    if(run.namespaceURI!==paragraph.namespaceURI)continue
    if(run.localName==='br')parts.push('\n')
    else if(run.localName==='r'||run.localName==='fld')parts.push(directChildren(run,'t')[0]?.textContent??'')
    else continue
    if(++cells>20000)throw Error('文本数量超过预览限制。')
   }
   if(!parts.length&&++cells>20000)throw Error('文本数量超过预览限制。')
   rows.push({values:[parts.join('')]})
  }
  const slide=doc.documentElement
  const slideName=format==='pptx'&&slide.localName==='sld'&&previewNamespaces.presentation.includes(slide.namespaceURI??'')
   ?directChildren(slide,'cSld')[0]?.getAttribute('name')?.trim():undefined
  pages.push({name:path.name||slideName||(format==='xlsx'?`工作表 ${pages.length+1}`:`幻灯片 ${pages.length+1}`),rows,...(columns&&direction?{columns,widths,direction,zoomScale,showGridLines,showRowColHeaders}:{})})
 }
 if(!pages.length)throw Error('此文档没有可预览的内容，请下载原件。')
 return pages
}
export function DocumentPreview({fileId,name,format,request,sourceRevision}:{fileId:string;name:string;format:'docx'|'xlsx'|'pptx';request:SettingsRequest;sourceRevision?:string|undefined}){
 const latestRequest=useRef(request)
 latestRequest.current=request
 const loading=useRef(true)
 const [attempt,setAttempt]=useState(0)
 const [phase,setPhase]=useState<'reading'|'rendering'>('reading')
 const [busy,setBusy]=useState(true)
 const [url,setUrl]=useState('')
 const [error,setError]=useState('')
 const [citationExpired,setCitationExpired]=useState(false)
 const [pages,setPages]=useState<PreviewPage[]>([])

 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller
  loading.current=true
  setPhase('reading');setPages([]);setUrl('');setError('');setCitationExpired(false);setBusy(true)
  void(async()=>{
   try{
    const metadata=await latestRequest.current<Metadata>(`/api/v1/files/${encodeURIComponent(fileId)}`)
    const endpoint=resolvePreviewContentUrl(fileId,metadata)
    if(sourceRevision!==undefined&&metadata.file.revision!==sourceRevision)throw new CitedRevisionChanged()
    if(signal.aborted)return
    setUrl(endpoint)
    const bytes=await previewBytes(endpoint,16*1024*1024,signal)
    if(signal.aborted)return
    setPhase('rendering')
    const result=await parseOfficePreview(bytes,format)
    if(!signal.aborted)setPages(result)
   }catch(error){
    if(!signal.aborted){
     const expired=error instanceof CitedRevisionChanged
     setCitationExpired(expired)
     setError(expired?'引用的版本已失效，请重新检索知识库。':'无法生成只读预览，可下载原件查看。')
    }
   }finally{
    if(!signal.aborted){loading.current=false;setBusy(false)}
   }
  })()
  return()=>controller.abort()
 },[fileId,format,sourceRevision,attempt])

 function retry(){
  if(loading.current)return
  loading.current=true
  setBusy(true)
  setAttempt(value=>value+1)
 }

 return <div className="document-loading-host" data-citation-expired={citationExpired} data-preview-revision={!busy&&url?new URL(url,location.href).searchParams.get('revision'):undefined}>
  {busy&&<DocumentLoading key={`${fileId}-${attempt}`} name={name} format={format} state={phase}/>}
  <div className="document-loading-content" data-loading={busy} aria-busy={busy}>
   <div className="document-preview-layout">
   <section className="document-preview-main" style={{height:'100%',overflow:'auto',padding:24}}>
    <Card title={name} extra={url&&<Button href={url} download={name}>下载原件</Button>}>
     <DocumentNotifications key={fileId} items={[
      {id:'preview-mode',level:'info',title:'只读预览',message:format==='docx'?'显示正文段落和表格中的文字。': '仅提取文本与缓存数值，不执行公式或外部连接，不保证原始排版。每张工作表最多显示 200 行、200 列。'},
      ...(error?[{id:'preview-error',level:'error' as const,title:'预览未完成',message:error,actions:!citationExpired&&<Button disabled={busy} onClick={retry}>重新加载预览</Button>}]:[]),
     ]}/>
     {pages.map((page,index)=>{
      const columnCount=Math.max(0,...page.rows.map(row=>row.values.length))
      const widths=page.widths?.slice(0,columnCount)
      if(widths?.length&&page.showRowColHeaders!==false)widths.unshift({chars:5,padding:0})
      const total=widths?.reduce((sum,width)=>({chars:sum.chars+width.chars,padding:sum.padding+width.padding}),{chars:0,padding:0})
      return <Card key={index} title={page.name} style={{marginTop:16}}>
      <div dir={page.direction} style={{overflow:'auto'}}>{page.word??(page.notice?<p>{page.notice}</p>:<table style={{zoom:page.zoomScale?page.zoomScale/100:undefined,...(total&&widths?.length?{tableLayout:'fixed',borderSpacing:0,width:columnSize(total)}:{})}}>
       {page.caption&&<caption>{page.caption}</caption>}
       {!!widths?.length&&<colgroup>{widths.map((width,index)=><col key={index} style={{width:columnSize(width)}}/>)}</colgroup>}
       {page.headers?<thead><tr>{page.headers.map(header=><th key={header} scope="col">{header}</th>)}</tr></thead>:format==='xlsx'&&page.showRowColHeaders!==false&&<thead><tr><th aria-hidden="true"/>{Array.from({length:columnCount},(_,column)=><th key={column} scope="col">{columnLabel(page.columns?.[column]??column)}</th>)}</tr></thead>}
       <tbody>{page.rows.map((row,rowIndex)=><tr key={rowIndex}>
        {row.number!==undefined&&page.showRowColHeaders!==false&&<th scope="row">{row.number}</th>}
        {row.values.map((value,column)=>row.spans?.get(column)===null?null:<td {...row.spans?.get(column)} dir={page.direction?'auto':undefined} key={column} style={{borderWidth:'1px',borderStyle:page.showGridLines===false?'none':'solid',borderColor:'var(--border)',overflowWrap:widths?'anywhere':undefined,padding:widths?'6px 2px':'6px 10px',whiteSpace:'pre-wrap'}}>{value}</td>)}
       </tr>)}</tbody>
      </table>)}</div>
     </Card>})}
    </Card>
   </section>
   </div>
  </div>
 </div>
}
