import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { ResponderEligibility } from './formPromptResponderStatus'
import {
  formPromptSubmitUsersQueryOptions,
  groupDirectoryQueryOptions,
  projectResponderEligibility,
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
  const hasEligibilityData =
    submitUsersQuery.data !== undefined && knownUsersQuery.data !== undefined && knownGroupsQuery.data !== undefined
  let status: ResponderEligibilityStatus
  if (!projectId) {
    status = 'unavailable'
  } else if (hasEligibilityData) {
    status = 'ready'
  } else if (hasError) {
    status = 'unavailable'
  } else {
    status = 'loading'
  }

  const eligibility = useMemo<ResponderEligibility | undefined>(() => {
    if (
      status !== 'ready' ||
      submitUsersQuery.data === undefined ||
      knownUsersQuery.data === undefined ||
      knownGroupsQuery.data === undefined
    ) {
      return undefined
    }
    return projectResponderEligibility(
      submitUsersQuery.data,
      knownUsersQuery.data,
      knownGroupsQuery.data
    )
  }, [status, submitUsersQuery.data, knownUsersQuery.data, knownGroupsQuery.data])

  return { status, eligibility }
}
