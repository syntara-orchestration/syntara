import type { ExecutionPlaneAPI } from '@syntara/contracts'
import { useQuery } from '@tanstack/react-query'

import { executionPlaneFetchClient } from '../../../client'
import { fetchAllPages, MAX_PAGE_SIZE } from '../../../utils/fetchAllPages'

export type ExecutionTargetOption = ExecutionPlaneAPI.components['schemas']['ExecutionTargetOption']

async function fetchAllEnabledExecutionTargets(): Promise<ExecutionTargetOption[]> {
  return fetchAllPages<ExecutionTargetOption>((cursor) =>
    executionPlaneFetchClient.GET('/api/execution_plane/v1/execution_target_options', {
      params: {
        query: {
          limit: MAX_PAGE_SIZE,
          cursor,
        },
      },
    })
  )
}

export function useAllEnabledExecutionTargets() {
  const {
    data: targets = [],
    isPending,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['all-enabled-execution-targets'],
    queryFn: fetchAllEnabledExecutionTargets,
  })

  return { targets, isLoading: isPending, isError, error, refetch }
}
