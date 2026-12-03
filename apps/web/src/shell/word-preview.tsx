import {Fragment,type ReactNode} from 'react'

const wordNamespaces=['http://schemas.openxmlformats.org/wordprocessingml/2006/main','http://purl.oclc.org/ooxml/wordprocessingml/main']
const containers=new Set(['body','ins','moveTo','sdtContent','customXml','smartTag','hyperlink','fldSimple','ruby','rubyBase'])
const hiddenProperties=new Set(['vanish','webHidden','specVanish'])

export function wordPreview(document:Document|null){
 const root=document?.documentElement
 const ns=root?.namespaceURI
 if(root?.localName!=='document'||!ns||!wordNamespaces.includes(ns))throw Error('Word 正文无效。')
 const child=(node:Element,name:string)=>Array.from(node.children).find(el=>el.namespaceURI===ns&&el.localName===name)
 const body=child(root,'body')
 if(!body)throw Error('Word 正文缺失。')
 let count=0
 function render(node:Element,depth:number):ReactNode{
  if(node.namespaceURI!==ns)return null
  if(++count>50000||depth>100)throw Error('Word 正文超过预览限制。')
  const children=()=>Array.from(node.children,(el,i)=><Fragment key={i}>{render(el,depth+1)}</Fragment>)
  if(containers.has(node.localName))return children()
  switch(node.localName){
   case 'sdt':{
    const content=child(node,'sdtContent')
    return content?render(content,depth+1):null
   }
   case 'p':return <p style={{minHeight:'1em',whiteSpace:'pre-wrap'}}>{children()}</p>
   case 'tbl':return <table style={{borderCollapse:'collapse'}}><tbody>{children()}</tbody></table>
   case 'tr':{
    const props=child(node,'trPr')
    return props&&child(props,'del')?null:<tr>{children()}</tr>
   }
   case 'tc':return <td style={{border:'1px solid var(--border)',padding:'0 8px',verticalAlign:'top'}}>{children()}</td>
   case 'r':{
    const props=child(node,'rPr')
    if(props&&Array.from(props.children).some(el=>el.namespaceURI===ns&&hiddenProperties.has(el.localName)&&
     !['false','0','off'].includes(el.getAttributeNS(ns,'val')??'')))return null
    return children()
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
