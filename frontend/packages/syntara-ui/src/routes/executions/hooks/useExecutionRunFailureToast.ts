import { useCallback, useEffect, useRef } from 'react'

import { useAlerts } from '../../../providers/alerts/AlertContext'

const FAILURE_TOAST_DESCRIPTION = 'View the run logs and copy to the editor to debug within the editor'

/** Shows a single error toast when an execution transitions into `failed` (merged live status from the page model). */
export function useExecutionRunFailureToast(
  executionStatus: string | undefined,
  workflowName: string | undefined
): void {
  const { showError } = useAlerts()

  const showFailureToast = useCallback(() => {
    showError({
      title: `${workflowName ?? 'Workflow'} run failed`,
      description: FAILURE_TOAST_DESCRIPTION,
    })
  }, [showError, workflowName])

  const seededStatusRef = useRef(false)
  const prevExecutionStatusRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (executionStatus === undefined) {
      return
    }
    if (!seededStatusRef.current) {
      seededStatusRef.current = true
      prevExecutionStatusRef.current = executionStatus
      return
    }
    const prev = prevExecutionStatusRef.current
    prevExecutionStatusRef.current = executionStatus
    if (executionStatus === 'failed' && prev && prev !== 'failed') {
      showFailureToast()
    }
  }, [executionStatus, showFailureToast])
}
