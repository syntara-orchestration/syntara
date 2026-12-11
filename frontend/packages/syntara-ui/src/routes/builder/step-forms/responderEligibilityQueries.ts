import type { Activity, AuthzAPI, UsersAPI } from '@syntara/contracts'
import { queryOptions, type QueryClient } from '@tanstack/react-query'

import { usersFetchClient } from '../../../client'
import { fetchAllPages, MAX_PAGE_SIZE } from '../../../utils/fetchAllPages'
import { accessFetchClient } from '../../access/accessClient'

import { hasLiteralFormPromptResponders, type ResponderEligibility } from './formPromptResponderStatus'

type WhoCanUser = AuthzAPI.components['schemas']['WhoCanUser']
type UserDirectoryEntry = UsersAPI.components['schemas']['UserDirectoryEntry']
type GroupDirectoryEntry = UsersAPI.components['schemas']['GroupDirectoryEntry']

export class PermissionDeniedError extends Error {
  constructor() {
    super('Permission denied')
    this.name = 'PermissionDeniedError'
  }
}

type WhoCanQueryParams = Readonly<{
  projectId?: string | null
  action: string
  resourceType: string
  queryKeyPrefix: string
}>

async function fetchAllAuthorizedUsers({
  projectId,
  action,
  resourceType,
}: Omit<WhoCanQueryParams, 'queryKeyPrefix'>): Promise<WhoCanUser[]> {
  if (!projectId) return []

  return fetchAllPages<WhoCanUser>((cursor) =>
    accessFetchClient
      .POST('/authz/who_can', {
        body: {
          action,
          resource_type: resourceType,
          sort: 'username',
          limit: MAX_PAGE_SIZE,
          cursor,
          resource_project: projectId,
        },
      })
      .then((result) => {
        if (result.error?.code === 'AUTHORIZATION_DENIED') {
          throw new PermissionDeniedError()
        }

        return { data: result.data, error: result.error }
      })
  )
}

export function whoCanProjectUsersQueryOptions({ projectId, action, resourceType, queryKeyPrefix }: WhoCanQueryParams) {
  return queryOptions({
    queryKey: [queryKeyPrefix, projectId, action, resourceType],
    queryFn: () => fetchAllAuthorizedUsers({ projectId, action, resourceType }),
    enabled: Boolean(projectId),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: (failureCount: number, error: Error) => {
      if (error instanceof PermissionDeniedError) return false
      return failureCount < 3
    },
  })
}

export function formPromptSubmitUsersQueryOptions(projectId?: string | null) {
  return whoCanProjectUsersQueryOptions({
    projectId,
    action: 'submit',
    resourceType: 'form_prompt',
    queryKeyPrefix: 'form-prompt-submit-users',
  })
}

async function fetchAllUserDirectory(): Promise<UserDirectoryEntry[]> {
  return fetchAllPages<UserDirectoryEntry>((cursor) =>
    usersFetchClient.GET('/users/directory', {
      params: { query: { sort: 'username', limit: MAX_PAGE_SIZE, cursor } },
    })
  )
}

async function fetchAllGroupDirectory(): Promise<GroupDirectoryEntry[]> {
  return fetchAllPages<GroupDirectoryEntry>((cursor) =>
    usersFetchClient.GET('/groups/directory', {
      params: { query: { sort: 'name', limit: MAX_PAGE_SIZE, cursor } },
    })
  )
}

export function userDirectoryQueryOptions(enabled = true) {
  return queryOptions({
    queryKey: ['user-directory'],
    queryFn: fetchAllUserDirectory,
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: 3,
  })
}

export function groupDirectoryQueryOptions(enabled = true) {
  return queryOptions({
    queryKey: ['approval-decide-groups'],
    queryFn: fetchAllGroupDirectory,
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: 3,
  })
}

/** Fetch fresh eligibility for validation gates, even when older data is already cached. */
export async function resolveResponderEligibility(
  queryClient: QueryClient,
  projectId?: string | null
): Promise<ResponderEligibility | undefined> {
  if (!projectId) return undefined

  try {
    // fetchQuery awaits a fresh result; ensureQueryData may return stale cached data immediately.
    const [eligibleUsers, knownUsers, knownGroups] = await Promise.all([
      queryClient.fetchQuery(formPromptSubmitUsersQueryOptions(projectId)),
      queryClient.fetchQuery(userDirectoryQueryOptions()),
      queryClient.fetchQuery(groupDirectoryQueryOptions()),
    ])

    return {
      eligibleUsernames: new Set(eligibleUsers.map((user) => user.username)),
      knownUsernames: new Set(knownUsers.map((user) => user.username)),
      knownGroupNames: new Set(knownGroups.map((group) => group.name)),
    }
  } catch {
    return undefined
  }
}

export function resolveResponderEligibilityForActivities(
  queryClient: QueryClient,
  projectId: string | null | undefined,
  activities: readonly Activity[]
): Promise<ResponderEligibility | undefined> | undefined {
  if (!projectId || !hasLiteralFormPromptResponders(activities)) return undefined
  return resolveResponderEligibility(queryClient, projectId)
}
