import { Button, DropdownItem } from '@patternfly/react-core'
import type { MouseEvent } from 'react'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { permissionTooltip } from '../../hooks/permissionUtils'
import { useCanI } from '../../hooks/useCanI'

type RetryFromFailureButtonProps = Readonly<{
  projectId: string
  /** Called with the element that triggered the open, or null when none is known. */
  onClick?: (trigger: HTMLElement | null) => void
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
          : (event?: MouseEvent) => {
              // Use the element that fired the event, not `document.activeElement`:
              // focus can move off the menu item as the menu closes, which silently
              // swallowed the open-panel call. A null trigger still opens the panel
              // (close() falls back to querying the opener by test id for focus).
              const target = event?.currentTarget
              onClick?.(target instanceof HTMLElement ? target : null)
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
      <Button
        variant="secondary"
        onClick={isDisabled ? undefined : (event) => onClick?.(event.currentTarget)}
        isAriaDisabled={isDisabled}
        data-testid="retry-from-failure-button"
      >
        Retry run from failure
      </Button>
    </DisabledWithTooltip>
  )
}
