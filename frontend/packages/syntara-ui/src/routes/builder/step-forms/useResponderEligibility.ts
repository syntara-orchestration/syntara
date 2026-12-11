import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { ResponderEligibility } from './formPromptResponderStatus'
import {
  formPromptSubmitUsersQueryOptions,
  groupDirectoryQueryOptions,
  userDirectoryQueryOptions,
} from './responderEligibilityQueries'

export type ResponderEligibilityStatus = 'ready' | 'loading' | 'unavailable'

export type UseResponderEligibilityResult = Readonly<{
  status: ResponderEligibilityStatus
  eligibility?: ResponderEligibility
}>

/** Shares the same query cache entries as the responder dropdowns. */
export function useResponderEligibility(projectId?: string | null): UseResponderEligibilityResult {
  const submitUsersQuery = useQuery(formPromptSubmitUsersQueryOptions(projectId))
  const knownUsersQuery = useQuery(userDirectoryQueryOptions(Boolean(projectId)))
  const knownGroupsQuery = useQuery(groupDirectoryQueryOptions(Boolean(projectId)))

  const hasError = Boolean(submitUsersQuery.error ?? knownUsersQuery.error ?? knownGroupsQuery.error ?? false)
  const hasPendingQuery = submitUsersQuery.isPending || knownUsersQuery.isPending || knownGroupsQuery.isPending
  const hasFetchingQuery = submitUsersQuery.isFetching || knownUsersQuery.isFetching || knownGroupsQuery.isFetching
  const hasPausedQuery = submitUsersQuery.isPaused || knownUsersQuery.isPaused || knownGroupsQuery.isPaused
  let status: ResponderEligibilityStatus = 'ready'
  if (!projectId || hasError) {
    status = 'unavailable'
  } else if (hasPendingQuery || hasFetchingQuery || hasPausedQuery) {
    status = 'loading'
  }

  const eligibility = useMemo<ResponderEligibility | undefined>(() => {
    if (status !== 'ready') return undefined
    const eligibility = {
      eligibleUsernames: new Set((submitUsersQuery.data?.items ?? []).map((user) => user.username)),
      knownUsernames: new Set((knownUsersQuery.data?.items ?? []).map((user) => user.username)),
      knownGroupNames: new Set((knownGroupsQuery.data?.items ?? []).map((group) => group.name)),
    }
    const completeness = {
      eligibleUsernames: submitUsersQuery.data?.isComplete ?? true,
      knownUsernames: knownUsersQuery.data?.isComplete ?? true,
      knownGroupNames: knownGroupsQuery.data?.isComplete ?? true,
    }

    return Object.values(completeness).every(Boolean) ? eligibility : { ...eligibility, completeness }
  }, [status, submitUsersQuery.data, knownUsersQuery.data, knownGroupsQuery.data])

  return { status, eligibility }
}
