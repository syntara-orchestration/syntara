import { ExecutionStatusEnum } from '@syntara/contracts'

/**
 * Poll execution query every 3s while status is pending or running.
 * Paused executions rely on WebSocket for approval state updates —
 * polling during paused would overwhelm the API when multiple
 * approval tests run in parallel (3 CI workers × 3s interval),
 * unless the stream is stale and REST must recover execution state.
 */
export function executionRefetchInterval(
  query: { state: { data?: { status?: string } } },
  isStreamStale = false
): number | false {
  const status = query.state.data?.status
  if (
    !status ||
    status === ExecutionStatusEnum.PENDING ||
    status === ExecutionStatusEnum.RUNNING ||
    (status === ExecutionStatusEnum.PAUSED && isStreamStale)
  ) {
    return 3000
  }
  return false
}

/**
 * Poll the runs list every 3s while any run on it is pending or running, as the
 * run detail page does, and every 30s otherwise, so runs started elsewhere and
 * paused runs that resume still show up without a reload.
 */
export function executionsListRefetchInterval(query: {
  state: { data?: { resources?: ReadonlyArray<{ status?: string | null }> } }
}): number {
  const resources = query.state.data?.resources ?? []
  const hasActiveRun = resources.some(
    ({ status }) => status === ExecutionStatusEnum.PENDING || status === ExecutionStatusEnum.RUNNING
  )
  return hasActiveRun ? 3000 : 30_000
}
