import { useQuery } from '@tanstack/react-query'

import { groupDirectoryQueryOptions } from './responderEligibilityQueries'

/**
 * Hook to fetch groups for the approval node approver-groups dropdown.
 *
 * Uses the lightweight `/groups/directory` endpoint (id + name only),
 * which is accessible to the `user` role via `group-directory:read`.
 * Note: groups are not filtered by approval:decide capability — the backend
 * validates group membership at decision time.
 */
export function useApprovalDecideGroups() {
  const { data, isPending, error, refetch } = useQuery(groupDirectoryQueryOptions())
  const groups = data?.items ?? []

  return {
    groups,
    isLoading: isPending,
    error,
    refetch,
  }
}
