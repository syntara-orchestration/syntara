import { MY_PROFILE_PERMISSIONS_PATH } from '../app/AppRoute'
import { SynLink } from '../components/SynLink'
import type { AlertMessage } from '../providers/alerts/AlertContext'

import {
  isNodeKindWriteDeniedError,
  isProjectScopedStepTypeWriteDenial,
  stepTypeProjectQualifier,
  workflowStepTypeWriteDeniedMessage,
} from './nodeKindDenials'

type DenialContext = 'project' | 'run' | { workflowName: string }

export function getStepTypeWriteDenialAlert(
  error: unknown,
  title: string,
  context?: DenialContext
): AlertMessage | undefined {
  if (!isNodeKindWriteDeniedError(error)) return undefined

  const isProjectScoped = isProjectScopedStepTypeWriteDenial(error)
  const qualifier = stepTypeProjectQualifier(isProjectScoped)
  let message: string
  if (context === 'project') {
    message = `One or more workflows contain step types that your assigned policies don't allow you to edit${qualifier}.`
  } else if (context === 'run') {
    message = `This run contains step types that your assigned policies don't allow you to write${qualifier}.`
  } else {
    message = workflowStepTypeWriteDeniedMessage(isProjectScoped, context?.workflowName)
  }

  return {
    title,
    description: (
      <>
        {message} <SynLink to={MY_PROFILE_PERMISSIONS_PATH}>Check your permissions</SynLink>.
      </>
    ),
  }
}
