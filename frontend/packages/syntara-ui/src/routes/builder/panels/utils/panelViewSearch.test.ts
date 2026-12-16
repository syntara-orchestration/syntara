import { describe, expect, it } from 'vitest'

import { countPanelViewMatches } from './panelViewSearch'

describe('countPanelViewMatches', () => {
  const data = { status: 'completed' }

  it('counts JSON punctuation that schema and table views do not show', () => {
    expect(countPanelViewMatches(data, '"', 'json', 'output')).toBe(4)
    expect(countPanelViewMatches(data, '"', 'schema', 'output')).toBe(0)
    expect(countPanelViewMatches(data, '"', 'table', 'output')).toBe(0)
  })

  it('counts schema field labels and values', () => {
    expect(countPanelViewMatches(data, 'completed', 'schema', 'output')).toBe(1)
    expect(countPanelViewMatches(data, 'status', 'schema', 'output')).toBeGreaterThan(0)
  })

  it('counts input schema leaves like the input tree', () => {
    expect(countPanelViewMatches(data, 'completed', 'schema', 'input')).toBe(1)
  })

  it('counts expandable input schema type badges like the input tree', () => {
    const nested = { payload: { status: 'done' } }
    expect(countPanelViewMatches(nested, '{}', 'schema', 'input')).toBeGreaterThan(0)
    expect(countPanelViewMatches(nested, 'payload', 'schema', 'input')).toBeGreaterThan(0)
  })
})
