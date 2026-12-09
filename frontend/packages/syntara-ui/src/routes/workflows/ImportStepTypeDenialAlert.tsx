// Generated with AI assistance: Codex (OpenAI)
import { Alert } from '@patternfly/react-core'

import { MY_PROFILE_PERMISSIONS_PATH } from '../../app/AppRoute'
import { SynLink } from '../../components/SynLink'

import { CHECK_PERMISSIONS_LABEL, type ImportWorkflowErrorAlert } from './importWorkflowErrors'

export function ImportStepTypeDenialAlert({ title, description }: Readonly<ImportWorkflowErrorAlert>) {
  return (
    <Alert
      variant="danger"
      isInline
      isLiveRegion
      component="h2"
      title={title}
      actionLinks={<SynLink to={MY_PROFILE_PERMISSIONS_PATH}>{CHECK_PERMISSIONS_LABEL}</SynLink>}
    >
      {description}
    </Alert>
  )
}
