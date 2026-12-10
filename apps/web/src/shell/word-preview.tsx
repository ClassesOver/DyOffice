import {Fragment,type ReactNode} from 'react'
import {JC_ALIGN} from '../../../../packages/docx-engine/src/paragraph-alignment'

const wordNamespaces=['http://schemas.openxmlformats.org/wordprocessingml/2006/main','http://purl.oclc.org/ooxml/wordprocessingml/main']
const containers=new Set(['body','ins','moveTo','sdtContent','customXml','smartTag','hyperlink','fldSimple','rubyBase'])
const hiddenProperties=new Set(['vanish','webHidden','specVanish'])

export function wordPreview(document:Document|null){
 const root=document?.documentElement
 const ns=root?.namespaceURI??null
 if(root?.localName!=='document'||!ns||!wordNamespaces.includes(ns))throw Error('Word 正文无效。')
 const child=(node:Element|undefined,name:string)=>Array.from(node?.children??[]).find(el=>el.namespaceURI===ns&&el.localName===name)
 const enabled=(property:Element|undefined)=>!!property&&!['false','0','off'].includes(property.getAttributeNS(ns,'val')??'')
 const body=child(root,'body')
 if(!body)throw Error('Word 正文缺失。')
 let count=0
 function checkLimit(depth:number){
  if(++count>50000||depth>100)throw Error('Word 正文超过预览限制。')
 }
 function* tableParts(parent:Element,name:'tr'|'tc',depth:number):Generator<Element>{
  checkLimit(depth)
  for(const el of parent.children){
   if(el.namespaceURI!==ns)continue
   if(el.localName===name)yield el
   else if(['sdt','sdtContent','ins','moveTo','customXml'].includes(el.localName))yield* tableParts(el,name,depth+1)
  }
 }
 function gridSize(props:Element|undefined,key:string,fallback:number){
  const value=Number(child(props,key)?.getAttributeNS(ns,'val'))
  return Number.isInteger(value)&&value>0?Math.min(value,1000):fallback
 }
 type Cell={node:Element;colSpan:number;rowSpan:number;merge:string|null}
 function table(node:Element,depth:number){
  const rows:{before:number;after:number;cells:Cell[]}[]=[]
  let previous=new Map<number,Cell>()
  for(const tr of tableParts(node,'tr',depth)){
   const props=child(tr,'trPr')
   if(child(props,'del'))continue
   const before=gridSize(props,'gridBefore',0),after=gridSize(props,'gridAfter',0)
   const cells:Cell[]=[]
   for(const tc of tableParts(tr,'tc',depth+1)){
    checkLimit(depth+2)
    const tcPr=child(tc,'tcPr')
    if(child(tcPr,'cellDel'))continue
    const width=gridSize(tcPr,'gridSpan',1)
    const horizontal=child(tcPr,'hMerge'),vertical=child(tcPr,'vMerge')
    const left=cells.at(-1)
    if(horizontal&&horizontal.getAttributeNS(ns,'val')!=='restart'&&left)left.colSpan+=width
    else cells.push({node:tc,colSpan:width,rowSpan:1,merge:vertical?(vertical.getAttributeNS(ns,'val')??'continue'):null})
   }
   const visible:Cell[]=[]
   const active=new Map<number,Cell>()
   let column=before
   for(const cell of cells){
    const above=previous.get(column)
    if(cell.merge==='continue'&&above&&above.colSpan===cell.colSpan){
     above.rowSpan++
     active.set(column,above)
    }else{
     visible.push(cell)
     if(cell.merge==='restart')active.set(column,cell)
    }
    column+=cell.colSpan
   }
   rows.push({before,after,cells:visible})
   previous=active
  }
  const rtl=enabled(child(child(node,'tblPr'),'bidiVisual'))
  return <table dir={rtl?'rtl':'ltr'} style={{borderCollapse:'collapse'}}><tbody>{rows.map((row,i)=><tr key={i}>
   {row.before>0&&<td colSpan={row.before} aria-hidden="true"/>}
   {row.cells.map((cell,j)=><td key={j} colSpan={cell.colSpan} rowSpan={cell.rowSpan} style={{border:'1px solid var(--border)',padding:'0 8px',verticalAlign:'top'}}>
    {Array.from(cell.node.children,(el,k)=><Fragment key={k}>{render(el,depth+3)}</Fragment>)}
   </td>)}
   {row.after>0&&<td colSpan={row.after} aria-hidden="true"/>}
  </tr>)}</tbody></table>
 }
 function render(node:Element,depth:number):ReactNode{
  if(node.namespaceURI!==ns)return null
  checkLimit(depth)
  const children=()=>Array.from(node.children,(el,i)=><Fragment key={i}>{render(el,depth+1)}</Fragment>)
  if(containers.has(node.localName))return children()
  switch(node.localName){
   case 'sdt':{
    const content=child(node,'sdtContent')
    return content?render(content,depth+1):null
   }
   case 'ruby':{
    const base=child(node,'rubyBase'),annotation=child(node,'rt')
    if(!base)return null
    const text=render(base,depth+1)
    if(!annotation)return text
    const lang=child(child(node,'rubyPr'),'lid')?.getAttributeNS(ns,'val')??undefined
    return <ruby>{text}<rt lang={lang}>{Array.from(annotation.children,(el,i)=><Fragment key={i}>{render(el,depth+2)}</Fragment>)}</rt></ruby>
   }
   case 'p':{
    const props=child(node,'pPr'),bidi=child(props,'bidi')
    const dir=bidi?(enabled(bidi)?'rtl':'ltr'):'auto'
    const jc=child(props,'jc')?.getAttributeNS(ns,'val')??''
    let align=Object.hasOwn(JC_ALIGN,jc)?JC_ALIGN[jc]:undefined
    if(dir==='rtl'&&(align==='left'||align==='right'))align=align==='left'?'right':'left'
    return <p dir={dir} style={{minHeight:'1em',whiteSpace:'pre-wrap',textAlign:align==='distribute'?'justify':align,textAlignLast:align==='distribute'?'justify':undefined}}>{children()}</p>
   }
   case 'tbl':return table(node,depth)
   case 'r':{
    const props=child(node,'rPr')
    if(props&&Array.from(props.children).some(el=>el.namespaceURI===ns&&hiddenProperties.has(el.localName)&&enabled(el)))return null
    let content:ReactNode=children()
    const doubleStrike=enabled(child(props,'dstrike'))
    if(doubleStrike||enabled(child(props,'strike')))content=<s style={doubleStrike?{textDecorationStyle:'double'}:undefined}>{content}</s>
    const alignment=child(props,'vertAlign')?.getAttributeNS(ns,'val')
    if(alignment==='subscript')return <sub>{content}</sub>
    if(alignment==='superscript')return <sup>{content}</sup>
    return content
   }
   case 't':return node.textContent
   case 'br':case 'cr':return '\n'
   case 'tab':case 'ptab':return '\t'
   case 'noBreakHyphen':return '\u2011'
   case 'softHyphen':return '\u00ad'
   default:return null
  }
 }
 return <article aria-label="Word 正文">{render(body,0)}</article>
}
