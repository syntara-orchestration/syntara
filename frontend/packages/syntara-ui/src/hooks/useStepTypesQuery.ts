import type { StepTypesAPI } from '@syntara/contracts'
import { useMemo } from 'react'

import { stepTypesClient } from '../client'

/** One workflow step type as the calling principal sees it in one project. */
export type NodeKind = StepTypesAPI.components['schemas']['StepTypePermissionRead']

/** Why the caller may not author one step type. */
export type BlockedStepType = StepTypesAPI.components['schemas']['StepTypeBlockedBy']

/** Path of `GET /step_types`, for cache invalidation after policy or role changes. */
export const STEP_TYPES_QUERY_PATH = '/step_types' as const

type UseStepTypesQueryOptions = {
  /** Skip the request (for example while no project is selected yet). */
  enabled?: boolean
  /** Fail fast instead of retrying: the builder gates authoring on the error state. */
  retry?: boolean
}

/**
 * Fetch the step-type permissions for the current principal in one project.
 *
 * Every authenticated user may call the endpoint: the response is reference
 * data plus the caller's own `step_type:write` verdict per kind (`can_write`)
 * and, when blocked, the Blocked step type naming it (`blocked_by`). One request
 * covers every step type, so the add-step panel never needs per-kind `can_i`
 * calls.
 *
 * The query is keyed by project: switching projects refetches, because a
 * project deny only applies in that project.
 *
 * @example
 * ```ts
 * const { nodeKindByKind, isLoading, isUnavailable } = useStepTypesQuery(projectId)
 * const script = nodeKindByKind.get('script')
 * const canAddScript = script?.can_write === true
 * ```
 */
export function useStepTypesQuery(projectId: string | null | undefined, options?: UseStepTypesQueryOptions) {
  const enabled = (options?.enabled ?? true) && Boolean(projectId)

  const query = stepTypesClient.useQuery(
    'get',
    STEP_TYPES_QUERY_PATH,
    { params: { query: { project_id: projectId ?? '' } } },
    { enabled, retry: options?.retry }
  )

  const nodeKinds = useMemo<NodeKind[]>(() => query.data ?? [], [query.data])

  const nodeKindByKind = useMemo(() => new Map(nodeKinds.map((entry) => [entry.kind, entry])), [nodeKinds])

  // First request for this project still in flight: callers show a loading
  // state rather than flashing every entry as disabled.
  const isLoading = enabled && query.isPending

  // Fail closed: when the endpoint fails or returns nothing, the panel must
  // not claim everything is allowed. The server still rejects the save.
  const isUnavailable = enabled && !query.isPending && (!query.isSuccess || nodeKinds.length === 0)

  return { query, nodeKinds, nodeKindByKind, isLoading, isUnavailable }
}
