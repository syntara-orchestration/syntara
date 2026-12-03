import type { OutputFieldDef } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import { countInputSchemaPreviewMatches } from './inputSchemaPreviewSearch'

const fields: OutputFieldDef[] = [
  { name: 'version', type: 'string', description: 'Trigger version' },
  { name: 'status', type: 'string', description: 'Run status' },
]

describe('countInputSchemaPreviewMatches', () => {
  it('counts field labels and descriptions in schema view', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'schema')).toBe(2)
    expect(countInputSchemaPreviewMatches(fields, 'version', 'table')).toBe(1)
  })

  it('ignores preview content for json view', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'json')).toBe(0)
  })

  it('returns zero for an empty search term', () => {
    expect(countInputSchemaPreviewMatches(fields, '   ', 'schema')).toBe(0)
  })
})
