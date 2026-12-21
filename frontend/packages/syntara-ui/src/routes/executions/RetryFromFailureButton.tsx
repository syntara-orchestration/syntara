import { DropdownItem } from '@patternfly/react-core'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynButton } from '../../components/SynButton'
import { permissionTooltip } from '../../hooks/permissionUtils'
import { useCanI } from '../../hooks/useCanI'

type RetryFromFailureButtonProps = Readonly<{
  projectId: string
  onClick?: (trigger: HTMLElement) => void
  asDropdownItem?: boolean
}>

const retryTooltip = permissionTooltip('retry this execution from failure', 'execution:run')

/**
 * "Retry run from failure" action for a failed execution.
 *
 * Opens the in-context retry review panel. Rendered only for executions the
 * backend accepts a retry-from-failure for; see `isRetryFromFailureEligible`.
 */
export function RetryFromFailureButton({ projectId, onClick, asDropdownItem = false }: RetryFromFailureButtonProps) {
  /* v8 ignore start -- v8 emits phantom branches from the compiled hook destructuring */
  const { allowed: canRun, isChecking } = useCanI('run', 'execution', { resourceProject: projectId })
  const permissionDenied = !isChecking && !canRun
  const isDisabled = !canRun || isChecking
  /* v8 ignore stop */

  return asDropdownItem ? (
    <DropdownItem
      value="retry-from-failure"
      onClick={
        isDisabled
          ? undefined
          : () => {
              if (document.activeElement instanceof HTMLElement) onClick?.(document.activeElement)
            }
      }
      isAriaDisabled={isDisabled}
      tooltipProps={permissionDenied ? { content: retryTooltip } : undefined}
      data-testid="retry-from-failure-button"
    >
      Retry run from failure
    </DropdownItem>
  ) : (
    <DisabledWithTooltip isDisabled={permissionDenied} content={retryTooltip}>
      <SynButton
        variant="secondary"
        onClick={isDisabled ? undefined : (event) => onClick?.(event.currentTarget)}
        isAriaDisabled={isDisabled}
        data-testid="retry-from-failure-button"
      >
        Retry run from failure
      </SynButton>
    </DisabledWithTooltip>
  )
}
