import type { OutputFieldDef } from '@syntara/contracts'
import { describe, expect, it, vi } from 'vitest'

import { buildMockJsonSkeleton, parseJsonObject } from './mockDataUtils'

const mockGetNodeOutputSchema = vi.fn<(nodeType: string) => OutputFieldDef[] | null>()

vi.mock('@syntara/contracts', () => ({
  getNodeOutputSchema: (nodeType: string) => mockGetNodeOutputSchema(nodeType),
}))

describe('buildMockJsonSkeleton', () => {
  it('returns empty object when no schema sources are available', () => {
    expect(buildMockJsonSkeleton(null, null)).toBe('{}')
  })

  it('returns empty object when nodeType has no schema and schemaFields is null', () => {
    mockGetNodeOutputSchema.mockReturnValue(null)
    expect(buildMockJsonSkeleton('unknown-type', null)).toBe('{}')
  })

  it('builds type-correct JSON from node type output schema', () => {
    mockGetNodeOutputSchema.mockReturnValue([
      { name: 'hostname', type: 'string', description: 'Host name' },
      { name: 'return_code', type: 'number', description: 'Exit code' },
      { name: 'enabled', type: 'boolean', description: 'Enabled' },
    ])

    const result = buildMockJsonSkeleton('script_python', null)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      hostname: '',
      return_code: 0,
      enabled: false,
    })
  })

  it('builds type-correct JSON from effective output field list (trigger input schema shape)', () => {
    const schemaFields: OutputFieldDef[] = [
      { name: 'event_type', type: 'string', description: 'Event' },
      { name: 'severity', type: 'number', description: 'Severity' },
      { name: 'ack', type: 'boolean', description: 'Ack' },
    ]

    const result = buildMockJsonSkeleton('alert_trigger', schemaFields)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      event_type: '',
      severity: 0,
      ack: false,
    })
    expect(mockGetNodeOutputSchema).not.toHaveBeenCalled()
  })

  it('falls back to provided schemaFields when input schema is absent', () => {
    const schemaFields: OutputFieldDef[] = [
      { name: 'result', type: 'string', description: 'Result' },
      { name: 'count', type: 'number', description: 'Count' },
    ]

    const result = buildMockJsonSkeleton(null, schemaFields)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      result: '',
      count: 0,
    })
  })

  it('uses provided schemaFields before node type when input schema is absent', () => {
    mockGetNodeOutputSchema.mockReturnValue([{ name: 'stdout', type: 'string', description: 'Output' }])

    const schemaFields: OutputFieldDef[] = [{ name: 'fallback', type: 'string', description: 'Fallback' }]

    const result = buildMockJsonSkeleton('script_python', schemaFields)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({ fallback: '' })
    expect(mockGetNodeOutputSchema).not.toHaveBeenCalled()
  })

  it('handles empty schema array from node type', () => {
    mockGetNodeOutputSchema.mockReturnValue([])
    expect(buildMockJsonSkeleton('script_python', null)).toBe('{}')
  })

  it('formats JSON with indentation', () => {
    const schemaFields: OutputFieldDef[] = [
      { name: 'a', type: 'string', description: 'A' },
      { name: 'b', type: 'string', description: 'B' },
    ]

    const result = buildMockJsonSkeleton(null, schemaFields)

    expect(result).toContain('\n')
    expect(result).toContain('  "a"')
    expect(result).toContain('  "b"')
  })
})

describe('parseJsonObject', () => {
  it('parses valid object JSON', () => {
    const result = parseJsonObject('{"key": "value", "count": 42}')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual({ key: 'value', count: 42 })
    }
  })

  it('parses empty object', () => {
    const result = parseJsonObject('{}')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual({})
    }
  })

  it('rejects array JSON', () => {
    const result = parseJsonObject('[1, 2, 3]')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('Mock data must be a JSON object')
    }
  })

  it('rejects null', () => {
    const result = parseJsonObject('null')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('Mock data must be a JSON object')
    }
  })

  it('rejects string primitive', () => {
    const result = parseJsonObject('"hello"')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('Mock data must be a JSON object')
    }
  })

  it('rejects number primitive', () => {
    const result = parseJsonObject('42')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('Mock data must be a JSON object')
    }
  })

  it('rejects boolean primitive', () => {
    const result = parseJsonObject('true')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('Mock data must be a JSON object')
    }
  })

  it('returns parse error for invalid JSON', () => {
    const result = parseJsonObject('{ invalid json }')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBeDefined()
      expect(result.error.length).toBeGreaterThan(0)
    }
  })

  it('returns parse error for incomplete JSON', () => {
    const result = parseJsonObject('{"key": ')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBeDefined()
    }
  })

  it('parses object with nested structures', () => {
    const result = parseJsonObject('{"nested": {"key": "value"}, "arr": [1, 2]}')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual({
        nested: { key: 'value' },
        arr: [1, 2],
      })
    }
  })
})
