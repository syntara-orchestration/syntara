// Generated with AI assistance: Codex (OpenAI)
import { Alert, AlertActionCloseButton, AlertGroup } from '@patternfly/react-core'
import { useCallback, useRef } from 'react'

import { MY_PROFILE_PERMISSIONS_PATH } from '../../app/AppRoute'
import { SynLink } from '../../components/SynLink'

import { CHECK_PERMISSIONS_LABEL, type ImportWorkflowErrorAlert } from './importWorkflowErrors'

type ImportStepTypeDenialAlertProps = Readonly<{
  denial?: ImportWorkflowErrorAlert
  onDismiss: () => void
}>

export function ImportStepTypeDenialAlert({ denial, onDismiss }: ImportStepTypeDenialAlertProps) {
  const toastContainer = useRef<HTMLDivElement>(null)
  // Keep the link inside the focus trap. The modal's animated transform would anchor the toast to the dialog.
  const appendTo = useCallback(() => toastContainer.current ?? document.body, [])

  return (
    <div ref={toastContainer}>
      <AlertGroup isToast isLiveRegion appendTo={appendTo}>
        {denial && (
          <Alert
            variant="danger"
            component="h2"
            title={denial.title}
            actionClose={<AlertActionCloseButton onClose={onDismiss} />}
            actionLinks={<SynLink to={MY_PROFILE_PERMISSIONS_PATH}>{CHECK_PERMISSIONS_LABEL}</SynLink>}
          >
            {denial.description}
          </Alert>
        )}
      </AlertGroup>
    </div>
  )
}
