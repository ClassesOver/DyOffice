import {parsePdfPageNumbers} from '@genoffice/i18n/print-range'

/** Same portrait paper sizes and range syntax as the desktop PDF editor. */
export const PDF_PAPER_SIZES=[
 {label:'A3',width:842,height:1191},
 {label:'A4',width:595,height:842},
 {label:'A5',width:420,height:595},
 {label:'Letter',width:612,height:792},
 {label:'Legal',width:612,height:1008},
] as const

export function parsePdfPageRanges(value:unknown,pageCount:number):readonly number[]|null{
 if(typeof value!=='string'||!Number.isSafeInteger(pageCount)||pageCount<1||pageCount>100)return null
 if(value.trim().toLowerCase()==='all')return Array.from({length:pageCount},(_,i)=>i+1)
 return parsePdfPageNumbers(value,pageCount)
}
