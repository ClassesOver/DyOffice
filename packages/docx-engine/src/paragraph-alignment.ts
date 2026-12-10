import type {ParaFormat} from './types'

export const JC_ALIGN: Record<string, ParaFormat['align']> = {
  left: 'left',
  start: 'left',
  center: 'center',
  right: 'right',
  end: 'right',
  both: 'justify',
  // kashida/Thai justification variants: plain justify for non-Arabic/Thai text
  lowKashida: 'justify',
  mediumKashida: 'justify',
  highKashida: 'justify',
  thaiDistribute: 'justify',
  distribute: 'distribute',
}
