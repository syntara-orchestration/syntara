import { RhUiWarningFillIcon } from '@patternfly/react-icons'

import { SynLabel } from '../../components/labels/SynLabel'

type InputPendingBadgeProps = {
  inputPending?: boolean
}

/**
 * Badge component that displays "Waiting for input" when inputPending is true.
 * Used to indicate that an execution has one or more approval or form prompt activities in WAITING status.
 */
export function InputPendingBadge({ inputPending }: Readonly<InputPendingBadgeProps>) {
  if (!inputPending) return null

  return (
    <SynLabel variant="outline" status="warning" icon={<RhUiWarningFillIcon />}>
      Waiting for input
    </SynLabel>
  )
}
