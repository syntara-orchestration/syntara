import { useQuery } from '@tanstack/react-query'

import { PermissionDeniedError, whoCanProjectUsersQueryOptions } from './responderEligibilityQueries'

export type UseWhoCanProjectUsersParams = {
  projectId?: string | null
  action: string
  resourceType: string
  queryKeyPrefix: string
}

/**
 * Fetch users authorized for a project-scoped (resource_type, action) pair via /authz/who_can.
 *
 * Disabled until projectId is set. Surfaces `isPermissionDenied` when the API returns
 * AUTHORIZATION_DENIED so callers can fall back to manual entry.
 */
export function useWhoCanProjectUsers({
  projectId,
  action,
  resourceType,
  queryKeyPrefix,
}: UseWhoCanProjectUsersParams) {
  const {
    data,
    isPending,
    isFetching,
    error,
    refetch,
  } = useQuery(whoCanProjectUsersQueryOptions({ projectId, action, resourceType, queryKeyPrefix }))
  const users = data?.items ?? []

  const isPermissionDenied = error instanceof PermissionDeniedError

  return {
    users,
    isLoading: isPending && isFetching,
    isPermissionDenied,
    error: isPermissionDenied ? null : error,
    refetch,
  }
}
