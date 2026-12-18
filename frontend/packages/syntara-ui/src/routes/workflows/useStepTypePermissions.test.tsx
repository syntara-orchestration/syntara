import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { stepTypesClient } from '../../client'
import { accessFetchClient } from '../access/accessClient'

import { getStepTypePermissionMessage, useStepTypePermissions } from './useStepTypePermissions'

const STEP_TYPE_DENIAL_MESSAGE =
  "This workflow contains step types that your assigned policies don't allow you to edit."
const SCOPED_DENIAL_MESSAGE =
  "This workflow contains step types that your assigned policies don't allow you to edit in this project."

vi.mock('../access/accessClient', () => ({
  accessFetchClient: { POST: vi.fn() },
}))

vi.mock('../../client', () => ({
  stepTypesClient: { useQuery: vi.fn() },
}))

const mockUseQuery = vi.mocked(stepTypesClient.useQuery)
const mockPost = vi.mocked(accessFetchClient.POST)

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

type RegistryKind = {
  kind: string
  category: string
  can_write: boolean
  blocked_by?: { kind: string; label: string; is_project_scoped?: boolean } | null
}

function mockRegistry(
  kinds: RegistryKind[],
  {
    isSuccess = true,
    isPending = false,
    isFetching = false,
    refetch,
  }: {
    isSuccess?: boolean
    isPending?: boolean
    isFetching?: boolean
    refetch?: ReturnType<typeof vi.fn>
  } = {}
) {
  mockUseQuery.mockReturnValue({
    data: kinds,
    isSuccess,
    isPending,
    isFetching,
    refetch: refetch ?? vi.fn().mockResolvedValue({}),
  })
}

const scriptBashBlocked: RegistryKind = {
  kind: 'script_bash',
  category: 'action',
  can_write: false,
  blocked_by: { kind: 'script_bash', label: 'Bash Script', is_project_scoped: false },
}

const waitAllowed: RegistryKind = {
  kind: 'wait',
  category: 'flow_control',
  can_write: true,
  blocked_by: null,
}

function manyUnknownKinds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `zz_${index}`)
}

describe('useStepTypePermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('checks every step type in the project with one registry request', () => {
    mockRegistry([scriptBashBlocked, waitAllowed])

    const { result } = renderHook(
      () => useStepTypePermissions(['script_bash', 'wait', ...manyUnknownKinds(2000)], 'project-1'),
      { wrapper: createWrapper() }
    )

    expect(mockUseQuery).toHaveBeenCalledTimes(1)
    expect(mockUseQuery).toHaveBeenCalledWith(
      'get',
      '/step_types',
      { params: { query: { project_id: 'project-1' } } },
      { enabled: true, retry: false }
    )
    expect(mockPost).not.toHaveBeenCalled()
    expect(result.current.blockedStepTypes).toEqual([
      { kind: 'script_bash', label: 'Bash Script', is_project_scoped: false },
    ])
    expect(result.current.canAuthor).toBe(false)
    expect(result.current.isChecking).toBe(false)
    expect(result.current.isError).toBe(false)
  })

  it('treats unknown step types as validation problems, not permission denials', () => {
    mockRegistry([waitAllowed])

    const { result } = renderHook(() => useStepTypePermissions(['wait', ...manyUnknownKinds(2000)], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(result.current.blockedStepTypes).toEqual([])
    expect(result.current.canAuthor).toBe(true)
    expect(result.current.isError).toBe(false)
    expect(mockUseQuery).toHaveBeenCalledTimes(1)
  })

  it('is checking while the registry request is in flight and fails closed when it is unavailable', () => {
    mockRegistry([], { isSuccess: false, isPending: true })

    const { result: pendingResult } = renderHook(() => useStepTypePermissions(['wait'], 'project-1'), {
      wrapper: createWrapper(),
    })
    expect(pendingResult.current.isChecking).toBe(true)
    expect(pendingResult.current.isError).toBe(false)
    expect(pendingResult.current.canAuthor).toBe(false)

    mockRegistry([], { isSuccess: false })
    const { result: failedResult } = renderHook(() => useStepTypePermissions(['wait'], 'project-1'), {
      wrapper: createWrapper(),
    })
    expect(failedResult.current.isChecking).toBe(false)
    expect(failedResult.current.isError).toBe(true)
    expect(failedResult.current.canAuthor).toBe(false)
    expect(failedResult.current.blockedStepTypes).toEqual([])
  })

  it('shows the checking state while a failed registry request is retried', () => {
    mockRegistry([], { isSuccess: false, isFetching: true })

    const { result } = renderHook(() => useStepTypePermissions(['wait'], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(result.current.isChecking).toBe(true)
    expect(result.current.isError).toBe(false)
    expect(result.current.canAuthor).toBe(false)
    expect(getStepTypePermissionMessage(result.current)).toBe('Checking step-type permissions.')
  })

  it('treats an empty type summary as valid and missing context as an error', async () => {
    mockRegistry([waitAllowed])

    const { result: emptyResult } = renderHook(() => useStepTypePermissions([], 'project-1'), {
      wrapper: createWrapper(),
    })
    expect(emptyResult.current.canAuthor).toBe(true)

    const retryContext = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useStepTypePermissions(null, 'project-1', { retryContext }), {
      wrapper: createWrapper(),
    })
    expect(result.current.isError).toBe(true)
    expect(result.current.canAuthor).toBe(false)
    expect(mockUseQuery).toHaveBeenCalledWith('get', '/step_types', expect.anything(), { enabled: false, retry: false })
    await act(async () => {
      await result.current.retry()
    })
    expect(retryContext).toHaveBeenCalledOnce()
  })

  it('retries the single registry request', async () => {
    const refetch = vi.fn().mockResolvedValue({})
    mockRegistry([waitAllowed], { refetch })

    const { result } = renderHook(() => useStepTypePermissions(['wait'], 'project-1'), {
      wrapper: createWrapper(),
    })

    await act(async () => result.current.retry())
    expect(refetch).toHaveBeenCalledOnce()
    expect(mockPost).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'project-scoped denial',
      blocked_by: { kind: 'script_bash', label: 'Bash Script', is_project_scoped: true },
      expectedMessage: SCOPED_DENIAL_MESSAGE,
    },
    {
      label: 'system-wide denial',
      blocked_by: { kind: 'script_bash', label: 'Bash Script', is_project_scoped: false },
      expectedMessage: STEP_TYPE_DENIAL_MESSAGE,
    },
  ])('explains a $label without policy details', ({ blocked_by, expectedMessage }) => {
    mockRegistry([{ kind: 'script_bash', category: 'action', can_write: false, blocked_by }])

    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(result.current.blockedStepTypes).toEqual([
      { kind: 'script_bash', label: 'Bash Script', is_project_scoped: blocked_by.is_project_scoped === true },
    ])
    expect(result.current.isProjectScoped).toBe(blocked_by.is_project_scoped === true)
    expect(getStepTypePermissionMessage(result.current)).toBe(expectedMessage)
  })

  it('falls back to a display name when a blocked kind carries no reason', () => {
    mockRegistry([{ kind: 'script_bash', category: 'action', can_write: false, blocked_by: null }])

    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(result.current.blockedStepTypes).toEqual([
      { kind: 'script_bash', label: 'Bash Script', is_project_scoped: false },
    ])
  })

  it('uses generic copy when the workflow has project-scoped and system-wide denials', () => {
    mockRegistry([
      {
        kind: 'script_bash',
        category: 'action',
        can_write: false,
        blocked_by: { kind: 'script_bash', label: 'Bash Script', is_project_scoped: true },
      },
      {
        kind: 'wait',
        category: 'flow_control',
        can_write: false,
        blocked_by: { kind: 'wait', label: 'Wait', is_project_scoped: false },
      },
    ])

    const { result } = renderHook(() => useStepTypePermissions(['script_bash', 'wait'], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(result.current.blockedStepTypes).toHaveLength(2)
    expect(result.current.isProjectScoped).toBe(false)
    expect(getStepTypePermissionMessage(result.current)).toBe(STEP_TYPE_DENIAL_MESSAGE)
  })

  it('skips the request while the hook is disabled', () => {
    mockRegistry([waitAllowed])

    const { result } = renderHook(() => useStepTypePermissions(['wait'], 'project-1', { enabled: false }), {
      wrapper: createWrapper(),
    })

    expect(mockUseQuery).toHaveBeenCalledWith('get', '/step_types', expect.anything(), { enabled: false, retry: false })
    expect(result.current.canAuthor).toBe(true)
    expect(result.current.isChecking).toBe(false)
    expect(result.current.isError).toBe(false)
  })
})

describe('getStepTypePermissionMessage', () => {
  it.each([
    {
      scenario: 'one blocked step type',
      blockedStepTypes: [{ kind: 'wait', label: 'Wait' }],
    },
    {
      scenario: 'multiple blocked step types',
      blockedStepTypes: [
        { kind: 'http_request', label: 'REST API' },
        { kind: 'script_bash', label: 'Bash Script' },
      ],
    },
  ])('uses the same message for $scenario', ({ blockedStepTypes }) => {
    expect(getStepTypePermissionMessage({ blockedStepTypes, isChecking: false, isError: false })).toBe(
      STEP_TYPE_DENIAL_MESSAGE
    )
  })

  it.each([
    [{ isChecking: false, isError: true }, 'Unable to check step-type permissions. Retry the check.'],
    [{ isChecking: true, isError: false }, 'Checking step-type permissions.'],
    [{ isChecking: false, isError: false }, 'Step-type permission is required.'],
  ])('preserves the permission-check message: %j', (status, message) => {
    expect(getStepTypePermissionMessage({ blockedStepTypes: [], ...status })).toBe(message)
  })
})
