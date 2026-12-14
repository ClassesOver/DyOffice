import { describe, expect, it } from 'vitest'

import { sanitizeFileBaseName } from '../src/renderer/file-actions'

describe('sanitizeFileBaseName', () => {
  it('keeps an ordinary heading as the file base', () => {
    expect(sanitizeFileBaseName('Quarterly report')).toBe('Quarterly report')
  })

  it('keeps a complete character at the filename limit and strips direction controls', () => {
    const prefix = '文'.repeat(37) + ' 季'
    expect(sanitizeFileBaseName('文'.repeat(37) + '\u2066季📊末')).toBe(prefix + '📊')
    expect(sanitizeFileBaseName('\u2066\u2069')).toBeNull()
  })

  it('declines Windows reserved names so the save keeps its Untitled name', () => {
    for (const reserved of ['CON', 'prn', 'AUX', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9']) {
      expect(sanitizeFileBaseName(reserved)).toBeNull()
    }
    expect(sanitizeFileBaseName('My CON file')).toBe('My CON file')
    expect(sanitizeFileBaseName('com10')).toBe('com10')
  })
})
