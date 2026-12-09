import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { stepTypesClient } from '../client'

import { STEP_TYPES_QUERY_PATH, useStepTypesQuery } from './useStepTypesQuery'

vi.mock('../client', () => ({
  stepTypesClient: {
    useQuery: vi.fn(),
  },
}))

const mockUseQuery = vi.mocked(stepTypesClient.useQuery)

function mockResponse(
  data: unknown,
  { isSuccess = true, isPending = false }: { isSuccess?: boolean; isPending?: boolean } = {}
) {
  mockUseQuery.mockReturnValue({ data, isSuccess, isPending })
}

const scriptKind = {
  kind: 'script_python',
  category: 'action' as const,
  can_write: false,
  blocked_by: {
    kind: 'script_python',
    label: 'Python Script',
  },
}

const apiKind = {
  kind: 'http_request',
  category: 'action' as const,
  can_write: true,
  blocked_by: null,
}

describe('useStepTypesQuery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('requests the step-type verdicts for the selected project', () => {
    mockResponse([apiKind])

    renderHook(() => useStepTypesQuery('project-1'))

    expect(mockUseQuery).toHaveBeenCalledWith(
      'get',
      STEP_TYPES_QUERY_PATH,
      { params: { query: { project_id: 'project-1' } } },
      { enabled: true }
    )
  })

  it('skips the request while no project is selected', () => {
    mockResponse(undefined)

    const { result } = renderHook(() => useStepTypesQuery(null))

    expect(mockUseQuery).toHaveBeenCalledWith(
      'get',
      STEP_TYPES_QUERY_PATH,
      { params: { query: { project_id: '' } } },
      { enabled: false }
    )
    expect(result.current.nodeKinds).toEqual([])
  })

  it('keys the node kinds by kind', () => {
    mockResponse([scriptKind, apiKind])

    const { result } = renderHook(() => useStepTypesQuery('project-1'))

    expect(result.current.nodeKindByKind.get('script_python')).toEqual(scriptKind)
    expect(result.current.nodeKindByKind.get('http_request')).toEqual(apiKind)
    expect(result.current.nodeKindByKind.get('condition')).toBeUndefined()
  })

  it('is unavailable when the request fails, so the panel fails closed', () => {
    mockResponse(undefined, { isSuccess: false })

    const { result } = renderHook(() => useStepTypesQuery('project-1'))

    expect(result.current.isUnavailable).toBe(true)
  })

  it('is unavailable when the endpoint returns nothing, so the panel fails closed', () => {
    mockResponse([])

    const { result } = renderHook(() => useStepTypesQuery('project-1'))

    expect(result.current.isUnavailable).toBe(true)
  })

  it('is loading, not unavailable, while the first request is in flight', () => {
    mockResponse(undefined, { isSuccess: false, isPending: true })

    const { result } = renderHook(() => useStepTypesQuery('project-1'))

    expect(result.current.isLoading).toBe(true)
    expect(result.current.isUnavailable).toBe(false)
  })

  it('is neither loading nor unavailable while no project is selected', () => {
    mockResponse(undefined, { isSuccess: false, isPending: true })

    const { result } = renderHook(() => useStepTypesQuery(null))

    expect(result.current.isLoading).toBe(false)
    expect(result.current.isUnavailable).toBe(false)
  })

  it('is available when the endpoint returns verdicts', () => {
    mockResponse([apiKind])

    const { result } = renderHook(() => useStepTypesQuery('project-1'))

    expect(result.current.isUnavailable).toBe(false)
  })
})
