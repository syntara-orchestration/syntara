import { Alert, StackItem } from '@patternfly/react-core'

import { SynButton } from '../../../../components/SynButton'
import { getErrorMessage, isRetryableError } from '../../../../utils/apiErrors'

type AAPErrorAlertProps = {
  readonly error: Error | null
  readonly onRetry: () => void
}

/**
 * Shared error alert for AAP resource loading failures.
 * Shows retry button for retryable errors (network, timeout, etc.).
 */
export function AAPErrorAlert({ error, onRetry }: AAPErrorAlertProps) {
  if (!error) return null

  return (
    <StackItem>
      <Alert
        variant="danger"
        title="Failed to load AAP resources"
        isInline
        actionLinks={
          isRetryableError(error) ? (
            <SynButton variant="link" onClick={onRetry}>
              Retry
            </SynButton>
          ) : undefined
        }
      >
        {getErrorMessage(error)}
      </Alert>
    </StackItem>
  )
}
