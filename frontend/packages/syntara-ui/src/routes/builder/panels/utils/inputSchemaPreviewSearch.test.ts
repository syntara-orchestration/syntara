import { describe, expect, it } from 'vitest'

import type { PreviewFieldDef } from './effectiveOutputSchema'
import { countInputSchemaPreviewMatches } from './inputSchemaPreviewSearch'

const fields: PreviewFieldDef[] = [
  { name: 'version', type: 'string', description: 'Trigger version' },
  { name: 'status', type: 'string', description: 'Run status' },
]

describe('countInputSchemaPreviewMatches', () => {
  it('counts field labels and descriptions in schema view', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'schema')).toBe(2)
  })

  it('counts the same as schema view in table view, since both render the same preview tree', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'table')).toBe(
      countInputSchemaPreviewMatches(fields, 'version', 'schema')
    )
    expect(countInputSchemaPreviewMatches(fields, 'version', 'table')).toBe(2)
  })

  it('recurses into children', () => {
    const withChildren: PreviewFieldDef[] = [
      {
        name: 'response_data',
        type: 'object',
        description: 'Submitted form values',
        children: [{ name: 'approval_status', type: 'string', description: 'Approval status' }],
      },
    ]
    expect(countInputSchemaPreviewMatches(withChildren, 'approval', 'schema')).toBe(2)
  })

  it('ignores preview content for json view', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'json')).toBe(0)
  })

  it('returns zero for an empty search term', () => {
    expect(countInputSchemaPreviewMatches(fields, '   ', 'schema')).toBe(0)
  })

  it('trims the search term to match InputSchemaPreview normalization', () => {
    expect(countInputSchemaPreviewMatches(fields, 'version', 'schema')).toBe(
      countInputSchemaPreviewMatches(fields, '  version  ', 'schema')
    )
  })
})
