import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchSubmitUsers, fetchKnownUsers, fetchKnownGroups } = vi.hoisted(() => ({
  fetchSubmitUsers: vi.fn(),
  fetchKnownUsers: vi.fn(),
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
    }),
    userDirectoryQueryOptions: (enabled = true) => ({
      queryKey: ['user-directory'],
      queryFn: fetchKnownUsers,
      enabled,
    }),
    groupDirectoryQueryOptions: (enabled = true) => ({
      queryKey: ['approval-decide-groups'],
      queryFn: fetchKnownGroups,
      enabled,
    }),
  }
})

import { useResponderEligibility } from './useResponderEligibility'

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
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
    fetchKnownUsers.mockResolvedValue({ items: [{ id: 'known-user', username: 'known-user' }], isComplete: true })
    fetchKnownGroups.mockResolvedValue({ items: [{ id: 'known-group', name: 'responders' }], isComplete: true })
  })

  it('returns eligibility sets when all queries resolve', async () => {
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.eligibility).toEqual({
      eligibleUsernames: new Set(['eligible-user']),
      knownUsernames: new Set(['known-user']),
      knownGroupNames: new Set(['responders']),
    })
  })

  it('reports loading until every enabled query settles', () => {
    fetchKnownGroups.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    expect(result.current).toEqual({ status: 'loading', eligibility: undefined })
  })

  it('reports unavailable without a project', () => {
    const { result } = renderHook(() => useResponderEligibility(undefined), { wrapper: createWrapper() })

    expect(result.current).toEqual({ status: 'unavailable', eligibility: undefined })
    expect(fetchSubmitUsers).not.toHaveBeenCalled()
    expect(fetchKnownUsers).not.toHaveBeenCalled()
    expect(fetchKnownGroups).not.toHaveBeenCalled()
  })

  it('reports unavailable when a source query fails', async () => {
    fetchKnownUsers.mockRejectedValue(new Error('Directory unavailable'))
    const { result } = renderHook(() => useResponderEligibility('project-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.status).toBe('unavailable'))
    expect(result.current.eligibility).toBeUndefined()
  })
})
