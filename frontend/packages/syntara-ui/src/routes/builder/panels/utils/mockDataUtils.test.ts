import type { OutputFieldDef } from '@syntara/contracts'
import { describe, expect, it, vi } from 'vitest'

import { buildMockJsonSkeleton, parseJsonObject } from './mockDataUtils'

const mockGetNodeOutputSchema = vi.fn<(nodeType: string) => OutputFieldDef[] | null>()

vi.mock('@syntara/contracts', () => ({
  getNodeOutputSchema: (nodeType: string) => mockGetNodeOutputSchema(nodeType),
}))

describe('buildMockJsonSkeleton', () => {
  it('returns empty object when no schema sources are available', () => {
    expect(buildMockJsonSkeleton(null, null, null)).toBe('{}')
  })

  it('returns empty object when nodeType has no schema and schemaFields is null', () => {
    mockGetNodeOutputSchema.mockReturnValue(null)
    expect(buildMockJsonSkeleton('unknown-type', null, null)).toBe('{}')
  })

  it('builds type-correct JSON from node type output schema', () => {
    mockGetNodeOutputSchema.mockReturnValue([
      { name: 'hostname', type: 'string', description: 'Host name' },
      { name: 'return_code', type: 'number', description: 'Exit code' },
      { name: 'enabled', type: 'boolean', description: 'Enabled' },
    ])

    const result = buildMockJsonSkeleton('script_python', null, null)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      hostname: '',
      return_code: 0,
      enabled: false,
    })
  })

  it('prefers configured trigger input schema over node type static output schema', () => {
    mockGetNodeOutputSchema.mockReturnValue([
      { name: 'scheduled_at', type: 'string', description: 'Scheduled' },
      { name: 'triggered_at', type: 'string', description: 'Triggered' },
    ])

    const inputSchema = {
      type: 'object',
      properties: {
        severity: { type: 'integer' },
        active: { type: 'boolean' },
      },
    }

    const result = buildMockJsonSkeleton('scheduled_trigger', null, inputSchema)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({ severity: 0, active: false })
    expect(mockGetNodeOutputSchema).not.toHaveBeenCalled()
  })

  it('templates from full input schema including integer and boolean fields', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        event_type: { type: 'string' },
        severity: { type: 'integer' },
        ack: { type: 'boolean' },
      },
    }

    const result = buildMockJsonSkeleton('alert_trigger', null, inputSchema)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      event_type: '',
      severity: 0,
      ack: false,
    })
  })

  it('falls back to provided schemaFields when input schema is absent', () => {
    const schemaFields: OutputFieldDef[] = [
      { name: 'result', type: 'string', description: 'Result' },
      { name: 'count', type: 'number', description: 'Count' },
    ]

    const result = buildMockJsonSkeleton(null, schemaFields, null)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({
      result: '',
      count: 0,
    })
  })

  it('uses provided schemaFields before node type when input schema is absent', () => {
    mockGetNodeOutputSchema.mockReturnValue([{ name: 'stdout', type: 'string', description: 'Output' }])

    const schemaFields: OutputFieldDef[] = [{ name: 'fallback', type: 'string', description: 'Fallback' }]

    const result = buildMockJsonSkeleton('script_python', schemaFields, null)
    const parsed: unknown = JSON.parse(result)

    expect(parsed).toEqual({ fallback: '' })
    expect(mockGetNodeOutputSchema).not.toHaveBeenCalled()
  })

  it('handles empty schema array from node type', () => {
    mockGetNodeOutputSchema.mockReturnValue([])
    expect(buildMockJsonSkeleton('script_python', null, null)).toBe('{}')
  })

  it('formats JSON with indentation', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
      },
    }

    const result = buildMockJsonSkeleton(null, null, inputSchema)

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
