import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { ResponderEligibility } from './formPromptResponderStatus'
import {
  formPromptSubmitUsersQueryOptions,
  groupDirectoryQueryOptions,
  projectResponderEligibility,
} from './responderEligibilityQueries'

export type ResponderLookupStatus = 'ready' | 'loading' | 'incomplete' | 'unavailable'

export type UseResponderEligibilityResult = Readonly<{
  userLookupStatus: ResponderLookupStatus
  groupLookupStatus: ResponderLookupStatus
  userIsFetching: boolean
  groupIsFetching: boolean
  eligibility: ResponderEligibility
}>

/** Shares the same query cache entries as the responder dropdowns. */
export function useResponderEligibility(projectId?: string | null): UseResponderEligibilityResult {
  const submitUsersQuery = useQuery(formPromptSubmitUsersQueryOptions(projectId))
  const knownGroupsQuery = useQuery(groupDirectoryQueryOptions(Boolean(projectId)))

  let userLookupStatus: ResponderLookupStatus = 'ready'
  if (!projectId || submitUsersQuery.error) {
    userLookupStatus = 'unavailable'
  } else if (!submitUsersQuery.data) {
    userLookupStatus = 'loading'
  } else if (!submitUsersQuery.data.isComplete) {
    userLookupStatus = 'incomplete'
  }

  let groupLookupStatus: ResponderLookupStatus = 'ready'
  if (knownGroupsQuery.error) {
    groupLookupStatus = 'unavailable'
  } else if (!knownGroupsQuery.data) {
    groupLookupStatus = 'loading'
  } else if (!knownGroupsQuery.data.isComplete) {
    groupLookupStatus = 'incomplete'
  }

  const eligibility = useMemo<ResponderEligibility>(() => {
    return projectResponderEligibility(
      userLookupStatus === 'unavailable'
        ? { items: [], isComplete: false }
        : (submitUsersQuery.data ?? { items: [], isComplete: false }),
      groupLookupStatus === 'unavailable'
        ? { items: [], isComplete: false }
        : (knownGroupsQuery.data ?? { items: [], isComplete: false })
    )
  }, [userLookupStatus, groupLookupStatus, submitUsersQuery.data, knownGroupsQuery.data])

  return {
    userLookupStatus,
    groupLookupStatus,
    userIsFetching: submitUsersQuery.isFetching,
    groupIsFetching: knownGroupsQuery.isFetching,
    eligibility,
  }
}
