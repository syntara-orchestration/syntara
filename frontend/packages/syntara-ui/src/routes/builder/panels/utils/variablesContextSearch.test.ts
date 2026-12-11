import { describe, expect, it } from 'vitest'

import { countVariablesContextMatches } from './variablesContextSearch'

describe('countVariablesContextMatches', () => {
  it('returns 0 for an empty query', () => {
    expect(countVariablesContextMatches({ name: 'wf', id: '1', version: 1, published: false, author: 'a' }, '')).toBe(0)
  })

  it('counts literal matches in workflow metadata values', () => {
    expect(
      countVariablesContextMatches(
        { name: 'demo-workflow', id: 'wf-99', version: 2, published: true, author: 'demo' },
        'demo'
      )
    ).toBeGreaterThan(0)
  })

  it('counts matches in context path labels', () => {
    expect(countVariablesContextMatches(undefined, 'workflow_context')).toBeGreaterThan(0)
  })

  it('counts only visible tree labels for runtime fields', () => {
    expect(countVariablesContextMatches(undefined, 'now')).toBe(1)
  })
})
