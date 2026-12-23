import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchSubmitUsers, fetchKnownGroups } = vi.hoisted(() => ({
  fetchSubmitUsers: vi.fn(),
  fetchKnownGroups: vi.fn(),
}))

vi.mock('./responderEligibilityQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./responderEligibilityQueries')>()
  return {
    ...actual,
    formPromptSubmitUsersQueryOptions: (projectId?: string | null) => ({
      queryKey: ['form-prompt-submit-users', projectId, 'submit', 'form_prompt'],
      queryFn: fetchSubmitUsers,
      enabled: Boolean(projectId),
      staleTime: 0,
      refetchOnMount: 'always',
    }),
    groupDirectoryQueryOptions: (enabled = true) => ({
      queryKey: ['approval-decide-groups'],
      queryFn: fetchKnownGroups,
      enabled,
      staleTime: 0,
      refetchOnMount: 'always',
    }),
  }
})

import { useResponderEligibility } from './useResponderEligibility'

function createWrapper(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
) {
  return ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
}

describe('useResponderEligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fetchSubmitUsers.mockResolvedValue({
      items: [{ id: 'submit-user', username: 'eligible-user' }],
      isComplete: true,
    })
    fetchKnownGroups.mockResolvedValue({ items: [{ id: 'known-group', name: 'responders' }], isComplete: true })
  })

  it('returns eligibility sets when all queries resolve', async () => {
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.userLookupStatus).toBe('ready'))
    expect(result.current).toEqual({
      userLookupStatus: 'ready',
      groupLookupStatus: 'ready',
      userIsFetching: false,
      groupIsFetching: false,
      eligibility: {
        eligibleUsernames: new Set(['eligible-user']),
        knownGroupNames: new Set(['responders']),
      },
    })
  })

  it('reports loading when neither source has returned data yet', () => {
    fetchSubmitUsers.mockReturnValue(new Promise(() => {}))
    fetchKnownGroups.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    expect(result.current).toEqual({
      userLookupStatus: 'loading',
      groupLookupStatus: 'loading',
      userIsFetching: true,
      groupIsFetching: true,
      eligibility: {
        eligibleUsernames: new Set(),
        knownGroupNames: new Set(),
        completeness: { eligibleUsernames: false, knownGroupNames: false },
      },
    })
  })

  it('keeps confirmed groups when the user eligibility lookup is still pending', async () => {
    fetchSubmitUsers.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.groupLookupStatus).toBe('ready'))
    expect(result.current.userLookupStatus).toBe('loading')
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(),
      knownGroupNames: new Set(['responders']),
      completeness: { eligibleUsernames: false, knownGroupNames: true },
    })
  })

  it('keeps confirmed groups when the user eligibility lookup fails', async () => {
    fetchSubmitUsers.mockRejectedValue(new Error('Permission lookup unavailable'))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.userLookupStatus).toBe('unavailable'))
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(),
      knownGroupNames: new Set(['responders']),
      completeness: { eligibleUsernames: false, knownGroupNames: true },
    })
  })

  it('keeps confirmed users when the group directory lookup fails', async () => {
    fetchKnownGroups.mockRejectedValue(new Error('Group directory unavailable'))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.groupLookupStatus).toBe('unavailable'))
    expect(result.current.userLookupStatus).toBe('ready')
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(['eligible-user']),
      knownGroupNames: new Set(),
      completeness: { eligibleUsernames: true, knownGroupNames: false },
    })
  })

  it('keeps cached eligibility ready while shared queries refetch on mount', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
    queryClient.setQueryData(['form-prompt-submit-users', 'project-1', 'submit', 'form_prompt'], {
      items: [{ id: 'submit-user', username: 'eligible-user' }],
      isComplete: true,
    })
    queryClient.setQueryData(['approval-decide-groups'], {
      items: [{ id: 'known-group', name: 'responders' }],
      isComplete: true,
    })
    fetchSubmitUsers.mockReturnValue(new Promise(() => {}))
    fetchKnownGroups.mockReturnValue(new Promise(() => {}))

    const { result } = renderHook(() => useResponderEligibility('project-1'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => {
      expect(fetchSubmitUsers).toHaveBeenCalledOnce()
      expect(fetchKnownGroups).toHaveBeenCalledOnce()
    })
    expect(result.current).toEqual({
      userLookupStatus: 'ready',
      groupLookupStatus: 'ready',
      userIsFetching: true,
      groupIsFetching: true,
      eligibility: {
        eligibleUsernames: new Set(['eligible-user']),
        knownGroupNames: new Set(['responders']),
      },
    })
  })

  it('reports unavailable without a project', () => {
    const { result } = renderHook(() => useResponderEligibility(undefined), { wrapper: createWrapper() })

    expect(result.current).toEqual({
      userLookupStatus: 'unavailable',
      groupLookupStatus: 'loading',
      userIsFetching: false,
      groupIsFetching: false,
      eligibility: {
        eligibleUsernames: new Set(),
        knownGroupNames: new Set(),
        completeness: { eligibleUsernames: false, knownGroupNames: false },
      },
    })
    expect(fetchSubmitUsers).not.toHaveBeenCalled()
    expect(fetchKnownGroups).not.toHaveBeenCalled()
  })

  it('reports unavailable when both sources fail before returning data', async () => {
    fetchSubmitUsers.mockRejectedValue(new Error('Permission lookup unavailable'))
    fetchKnownGroups.mockRejectedValue(new Error('Directory unavailable'))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.userLookupStatus).toBe('unavailable'))
    expect(result.current.groupLookupStatus).toBe('unavailable')
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(),
      knownGroupNames: new Set(),
      completeness: { eligibleUsernames: false, knownGroupNames: false },
    })
  })

  it('drops stale cached statuses for a source after its background refetch fails', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
    queryClient.setQueryData(['form-prompt-submit-users', 'project-1', 'submit', 'form_prompt'], {
      items: [{ id: 'submit-user', username: 'eligible-user' }],
      isComplete: true,
    })
    queryClient.setQueryData(['approval-decide-groups'], {
      items: [{ id: 'known-group', name: 'responders' }],
      isComplete: true,
    })
    fetchSubmitUsers.mockRejectedValue(new Error('Permission lookup unavailable'))
    fetchKnownGroups.mockRejectedValue(new Error('Group directory unavailable'))

    const { result } = renderHook(() => useResponderEligibility('project-1'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => {
      expect(result.current.userLookupStatus).toBe('unavailable')
      expect(result.current.groupLookupStatus).toBe('unavailable')
    })
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(),
      knownGroupNames: new Set(),
      completeness: { eligibleUsernames: false, knownGroupNames: false },
    })
  })
})
