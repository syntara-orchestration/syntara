import { Alert } from '@patternfly/react-core'

import { MY_PROFILE_PERMISSIONS_PATH } from '../../../app/AppRoute'
import { SynLink } from '../../../components/SynLink'
import { stepTypeProjectQualifier } from '../../../utils/nodeKindDenials'

type BlockedStepTypesAlertProps = Readonly<{
  action: 'publish' | 'restore'
  /** Whether every deny is scoped to the workflow's project. */
  isProjectScoped?: boolean
}>

/** Warning shown when the selected version contains step types the caller may not write. */
export function BlockedStepTypesAlert({ action, isProjectScoped }: BlockedStepTypesAlertProps) {
  const explanation =
    action === 'restore'
      ? 'Restoring would copy the steps from this version into a new draft.'
      : 'Publishing would make this version available to run.'

  return (
    <Alert
      variant="warning"
      isInline
      title={`Cannot ${action} this version`}
      actionLinks={<SynLink to={MY_PROFILE_PERMISSIONS_PATH}>Check your permissions</SynLink>}
    >
      {`${explanation} Your assigned policies don't allow you to edit one or more of those steps${stepTypeProjectQualifier(isProjectScoped)}.`}
    </Alert>
  )
}
