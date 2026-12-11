import type { AuthzAPI, UsersAPI } from '@syntara/contracts'
import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../client', () => ({
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
  usersFetchClient: { GET: vi.fn() },
}))

vi.mock('../../access/accessClient', () => ({
  accessFetchClient: { POST: vi.fn() },
}))

import { usersFetchClient } from '../../../client'
import { accessFetchClient } from '../../access/accessClient'

import {
  formPromptSubmitUsersQueryOptions,
  groupDirectoryQueryOptions,
  resolveResponderEligibility,
  userDirectoryQueryOptions,
} from './responderEligibilityQueries'

type WhoCanUser = AuthzAPI.components['schemas']['WhoCanUser']
type UserDirectoryEntry = UsersAPI.components['schemas']['UserDirectoryEntry']
type GroupDirectoryEntry = UsersAPI.components['schemas']['GroupDirectoryEntry']

const mockGET = vi.mocked(usersFetchClient.GET)
const mockPOST = vi.mocked(accessFetchClient.POST)

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
}

function mockDirectories(
  users: UserDirectoryEntry[] = [{ id: 'user-1', username: 'directory-user' }],
  groups: GroupDirectoryEntry[] = [{ id: 'group-1', name: 'responders' }]
) {
  mockGET
    .mockResolvedValueOnce({
      data: { resources: users, next: null },
      error: undefined,
      response: new Response(),
    })
    .mockResolvedValueOnce({
      data: { resources: groups, next: null },
      error: undefined,
      response: new Response(),
    })
}

describe('responderEligibilityQueries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('resolves current directory and permission data into eligibility sets', async () => {
    mockDirectories()
    const eligibleUsers: WhoCanUser[] = [{ id: 'user-2', username: 'allowed-user' }]
    mockPOST.mockResolvedValue({ data: { resources: eligibleUsers, next: null }, error: undefined })

    await expect(resolveResponderEligibility(createQueryClient(), 'project-1')).resolves.toEqual({
      eligibleUsernames: new Set(['allowed-user']),
      knownUsernames: new Set(['directory-user']),
      knownGroupNames: new Set(['responders']),
    })
    expect(mockGET).toHaveBeenCalledTimes(2)
    expect(mockPOST).toHaveBeenCalledOnce()
  })

  it('returns unavailable without making unscoped queries when there is no project', async () => {
    await expect(resolveResponderEligibility(createQueryClient())).resolves.toBeUndefined()
    expect(mockGET).not.toHaveBeenCalled()
    expect(mockPOST).not.toHaveBeenCalled()
  })

  it('returns unavailable when who_can denies access', async () => {
    mockDirectories()
    mockPOST.mockResolvedValue({ data: undefined, error: { code: 'AUTHORIZATION_DENIED' } })

    await expect(resolveResponderEligibility(createQueryClient(), 'project-1')).resolves.toBeUndefined()
  })

  it('returns unavailable when a source query fails', async () => {
    mockGET.mockRejectedValue(new Error('Directory unavailable'))
    mockPOST.mockResolvedValue({ data: { resources: [], next: null }, error: undefined })

    await expect(resolveResponderEligibility(createQueryClient(), 'project-1')).resolves.toBeUndefined()
  })

  it('waits for fresh results instead of returning cached eligibility', async () => {
    mockDirectories(
      [{ id: 'user-new', username: 'fresh-directory-user' }],
      [{ id: 'group-new', name: 'fresh-group' }]
    )
    let finishWhoCan: ((result: unknown) => void) | undefined
    mockPOST.mockReturnValue(
      new Promise((resolve) => {
        finishWhoCan = resolve
      })
    )

    const queryClient = createQueryClient()
    queryClient.setQueryData(formPromptSubmitUsersQueryOptions('project-1').queryKey, {
      items: [{ id: 'user-old', username: 'old-user' }],
      isComplete: true,
    })
    queryClient.setQueryData(userDirectoryQueryOptions().queryKey, {
      items: [{ id: 'user-old', username: 'old-directory-user' }],
      isComplete: true,
    })
    queryClient.setQueryData(groupDirectoryQueryOptions().queryKey, {
      items: [{ id: 'group-old', name: 'stale-group' }],
      isComplete: true,
    })

    let completed = false
    const resolution = resolveResponderEligibility(queryClient, 'project-1').then((eligibility) => {
      completed = true
      return eligibility
    })

    await vi.waitFor(() => expect(mockPOST).toHaveBeenCalledOnce())
    expect(completed).toBe(false)
    finishWhoCan?.({ data: { resources: [{ id: 'user-new', username: 'fresh-user' }], next: null }, error: undefined })

    await expect(resolution).resolves.toEqual({
      eligibleUsernames: new Set(['fresh-user']),
      knownUsernames: new Set(['fresh-directory-user']),
      knownGroupNames: new Set(['fresh-group']),
    })
    expect(mockGET).toHaveBeenCalledTimes(2)
  })
})
