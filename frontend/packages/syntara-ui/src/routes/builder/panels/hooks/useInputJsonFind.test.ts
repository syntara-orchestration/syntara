import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useInputJsonFind } from './useInputJsonFind'
import type { UpstreamStepInfo } from './useUpstreamSteps'

const mockGetNodeOutputSchema = vi.fn()

vi.mock('@syntara/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@syntara/contracts')>()
  return {
    ...actual,
    getNodeOutputSchema: (nodeType: string) =>
      mockGetNodeOutputSchema(nodeType) as ReturnType<typeof actual.getNodeOutputSchema>,
  }
})

const triggerNode: UpstreamStepInfo = { id: 'trigger-0', name: 'Manual', type: 'manual_trigger' }

describe('useInputJsonFind', () => {
  it('counts expected-schema preview matches when execution data is missing', () => {
    mockGetNodeOutputSchema.mockReturnValue([{ name: 'version', type: 'string', description: 'Trigger version' }])

    const { result } = renderHook(() =>
      useInputJsonFind({
        effectiveUpstream: [triggerNode],
        mergedExecutionData: null,
        expandedSections: {},
        setExpandedSections: vi.fn(),
        triggers: undefined,
      })
    )

    act(() => {
      result.current.handleSearchTermChange('Trigger version')
    })

    expect(result.current.getUpstreamSectionMatchCount('trigger-0')).toBe(1)
    expect(result.current.jsonMatchStatus).toBe('1 match')
  })

  it('excludes preview-only sections from json view totals', () => {
    mockGetNodeOutputSchema.mockReturnValue([{ name: 'version', type: 'string', description: 'Trigger version' }])

    const { result } = renderHook(() =>
      useInputJsonFind({
        effectiveUpstream: [triggerNode],
        mergedExecutionData: null,
        expandedSections: {},
        setExpandedSections: vi.fn(),
        triggers: undefined,
      })
    )

    act(() => {
      result.current.handleSearchTermChange('Trigger version')
    })

    act(() => {
      result.current.handleViewChange('json')
    })

    expect(result.current.getUpstreamSectionMatchCount('trigger-0')).toBe(0)
    expect(result.current.jsonMatchStatus).toBe('No matches')
  })
})
