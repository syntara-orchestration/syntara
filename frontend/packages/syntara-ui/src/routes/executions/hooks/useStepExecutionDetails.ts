import { useEffect, useMemo, useRef } from 'react'

import { executionsClient } from '../../../client'
import { detachPromise } from '../../../utils/detachPromise'
import { orderFormActivityData } from '../../builder/utils/formFieldOrder'
import type { ActivityStatus } from '../../workflows/execution/types'
import { parseCompositeKey } from '../../workflows/execution/utils/activityState'

type StepExecutionDetails = {
  /** Resolved config values passed to the activity at runtime */
  inputData: Record<string, unknown> | null
  /** Activity results after output mapping */
  outputData: Record<string, unknown> | null
  isLoading: boolean
  error: unknown
  refetch: () => Promise<unknown>
}

export type StepExecutionDetailsOptions = {
  activityStatus?: ActivityStatus
  iteration?: number | null
  stepType?: string
  formFieldOrder?: readonly string[]
  /** Client-side output when the backend has no ActivityExecution (e.g. skipped mock data) */
  fallbackOutputData?: Record<string, unknown> | null
}

/**
 * Fetches execution details (input/output data) for a specific workflow step.
 *
 * Uses the `activity_name` query parameter for server-side filtering,
 * so only the matching activity is returned from the API.
 *
 * When `activityStatus` changes (e.g. from WebSocket updates), the query
 * refetches so the Parameters/Output panes stay current.
 *
 * A pre-resolved (mock data) node is never actually run by the backend, so no
 * ActivityExecution record exists for it and the query returns no resource.
 * `fallbackOutputData` (the node's in-memory ActivityState.outputData) is used
 * as the Output pane content in that case.
 */
export function useStepExecutionDetails(
  stepId: string,
  executionId: string | null | undefined,
  { activityStatus, iteration, stepType, formFieldOrder, fallbackOutputData }: StepExecutionDetailsOptions = {}
): StepExecutionDetails {
  const { baseId, iteration: keyIteration } = parseCompositeKey(stepId)
  const effectiveIteration = iteration ?? keyIteration
  const activityName =
    effectiveIteration != null && effectiveIteration > 0 ? `${baseId}#iter-${effectiveIteration}` : baseId

  const queryResult = executionsClient.useQuery(
    'get',
    '/executions/{execution_id}/kafka_compatible_activities',
    {
      params: {
        path: { execution_id: executionId ?? '' },
        query: { activity_name: activityName, limit: 1 },
      },
    },
    { enabled: !!executionId && !!stepId }
  )

  const { data, isLoading, error, refetch } = queryResult

  const prevStatusRef = useRef(activityStatus)
  useEffect(() => {
    if (prevStatusRef.current !== activityStatus) {
      prevStatusRef.current = activityStatus
      detachPromise(refetch())
    }
  }, [activityStatus, refetch])

  const activity = data?.resources?.[0]

  return useMemo(() => {
    if (!activity) {
      const outputData = orderFormActivityData(fallbackOutputData ?? null, stepType, formFieldOrder, 'output')
      return { inputData: null, outputData, isLoading, error, refetch }
    }

    // Contract types input_data as Record<string, never> — the runtime values
    // are arbitrary JSON objects, so we widen to Record<string, unknown>.
    // output_data is already typed as Record<string, unknown> | null in the contract.
    return {
      inputData: orderFormActivityData(activity.input_data ?? null, stepType, formFieldOrder, 'input'),
      outputData: orderFormActivityData(activity.output_data ?? null, stepType, formFieldOrder, 'output'),
      isLoading,
      error,
      refetch,
    }
  }, [activity, error, fallbackOutputData, formFieldOrder, isLoading, refetch, stepType])
}
