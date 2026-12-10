import { PDFDropdown, PDFHexString, PDFName, PDFOptionList, type PDFFont } from '../shared/pdf-lib'

type ChoiceField = PDFOptionList | PDFDropdown

/** Write export values to /V and their zero-based option indices to /I. */
export function setMultipleChoices(field: ChoiceField, selected: readonly string[]): void {
  if (!field.isMultiselect()) throw new Error('Field does not allow multiple selections')
  const options = field.acroField.getOptions().map(option => option.value.decodeText())
  const positions = new Map(options.map((option, index) => [option, index]))
  const indices = selected.map(value => {
    const index = positions.get(value)
    if (index === undefined) throw new Error('Unknown choice option')
    return index
  }).sort((a, b) => a - b)
  const dict = field.acroField.dict
  const values = selected.map(value => PDFHexString.fromText(value))
  const key = PDFName.of('V')
  if (values.length) dict.set(key, values.length === 1 ? values[0]! : dict.context.obj(values))
  else dict.delete(key)
  if (indices.length) dict.set(PDFName.of('I'), dict.context.obj(indices))
  else dict.delete(PDFName.of('I'))
  field.doc.getForm().markFieldAsDirty(field.ref)
}

/** pdf-lib draws choice appearances using display labels, while /V stores export values. */
export function updateMultipleChoiceAppearance(field: ChoiceField, font: PDFFont): void {
  const dict = field.acroField.dict
  const key = PDFName.of('V')
  const original = dict.get(key)
  if (!original) return field.defaultUpdateAppearances(font)
  const options = new Map(field.acroField.getOptions().map(({value, display}) => [value.decodeText(), display ?? value]))
  const labels = field.getSelected().map(value => options.get(value) ?? PDFHexString.fromText(value))
  try {
    dict.set(key, labels.length === 1 ? labels[0]! : dict.context.obj(labels))
    field.defaultUpdateAppearances(font)
  } finally {
    dict.set(key, original)
  }
}
