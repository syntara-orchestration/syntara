import { describe, expect, it } from 'vitest'

import { matchesJsonSchemaType, validateAgainstSchema } from './simpleJsonSchemaValidation'

describe('matchesJsonSchemaType', () => {
  it('matches string', () => {
    expect(matchesJsonSchemaType('x', 'string')).toBe(true)
    expect(matchesJsonSchemaType(1, 'string')).toBe(false)
    expect(matchesJsonSchemaType(null, 'string')).toBe(false)
  })

  it('matches integer', () => {
    expect(matchesJsonSchemaType(3, 'integer')).toBe(true)
    expect(matchesJsonSchemaType(3.5, 'integer')).toBe(false)
  })

  it('matches object excluding arrays', () => {
    expect(matchesJsonSchemaType({}, 'object')).toBe(true)
    expect(matchesJsonSchemaType([], 'object')).toBe(false)
  })
})

describe('validateAgainstSchema', () => {
  const schema = {
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
  }

  it('reports missing required fields', () => {
    expect(validateAgainstSchema({}, schema)).toEqual(['Missing required field: "name"'])
  })

  it('reports type mismatches', () => {
    const errors = validateAgainstSchema({ name: 42 }, schema)
    expect(errors).toContain('Field "name" should be string, got number')
  })

  it('returns no errors when data matches', () => {
    expect(validateAgainstSchema({ name: 'ok' }, schema)).toEqual([])
  })

  it('validates properties when type is omitted', () => {
    const schemaWithoutType = {
      properties: { severity: { type: 'integer' } },
    }

    const errors = validateAgainstSchema({ severity: 'high' }, schemaWithoutType)
    expect(errors).toContain('Field "severity" should be integer, got string')
  })

  it('treats explicit null as present for required fields but still type-checks', () => {
    const errors = validateAgainstSchema({ name: null }, schema)
    expect(errors).not.toContain('Missing required field: "name"')
    expect(errors).toContain('Field "name" should be string, got object')
  })

  it('rejects null for typed non-required properties', () => {
    const optionalSchema = {
      type: 'object',
      properties: { label: { type: 'string' } },
    }

    expect(validateAgainstSchema({ label: null }, optionalSchema)).toContain(
      'Field "label" should be string, got object'
    )
  })
})
