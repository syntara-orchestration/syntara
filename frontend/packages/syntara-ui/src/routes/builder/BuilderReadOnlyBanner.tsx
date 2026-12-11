import { Alert, AlertActionLink, StackItem } from '@patternfly/react-core'
import { useState, type ReactNode } from 'react'

import { MY_PROFILE_PERMISSIONS_PATH } from '../../app/AppRoute'
import { SynLink } from '../../components/SynLink'
import { stepTypesReadOnlyAnnouncement, workflowStepTypeWriteDeniedMessage } from '../../utils/nodeKindDenials'

type BuilderReadOnlyBannerProps = Readonly<{
  canEdit: boolean
  isLoading: boolean
  isBuiltin: boolean
  hasBlockedStepTypes?: boolean
  isProjectScoped?: boolean
  permissionCheckError?: boolean
  onRetryPermissionCheck?: () => void
  runUsesSavedVersion?: boolean
  /** The open step editor explains the read-only state itself, next to the step's fields. */
  isStepEditorOpen?: boolean
}>

/** The step editor's read-only notice when blocked step types lock the workflow. */
export function StepTypesReadOnlyReason({ isProjectScoped }: Readonly<{ isProjectScoped?: boolean }>) {
  return (
    <>
      This step is read-only. <StepTypeRestrictionDescription isProjectScoped={isProjectScoped} />
    </>
  )
}

function StepTypeRestrictionDescription({ isProjectScoped }: Readonly<{ isProjectScoped?: boolean }>) {
  return (
    <>
      {workflowStepTypeWriteDeniedMessage(isProjectScoped)} Check your{' '}
      <SynLink to={MY_PROFILE_PERMISSIONS_PATH}>permissions</SynLink>.
    </>
  )
}

type PermissionStatus = 'checking' | 'error' | 'read-only' | 'editable'

/**
 * Announces permission changes through the status region without stealing focus. The read-only
 * announcement is passed in so blocked step types can explain themselves, scoped, like the
 * visible alert. It re-announces when the read-only message itself changes — the blocked
 * step-type checks can settle after the workflow permission check flips the banner read-only.
 */
function usePermissionAnnouncement(status: PermissionStatus, readOnlyMessage: string) {
  const [previous, setPrevious] = useState({
    status,
    readOnlyMessage,
    message: '',
    needsRecovery: status !== 'editable' && status !== 'checking',
  })
  if (previous.status !== status || (status === 'read-only' && previous.readOnlyMessage !== readOnlyMessage)) {
    const messages = {
      checking: '',
      error: 'Unable to check step-type permissions.',
      'read-only': readOnlyMessage,
      editable: 'Editing access restored.',
    }
    const message = status === 'editable' && !previous.needsRecovery ? '' : messages[status]
    const needsRecovery = status === 'checking' ? previous.needsRecovery : status !== 'editable'
    setPrevious({ status, readOnlyMessage, message, needsRecovery })
    return message
  }
  return previous.message
}

function shouldShowAlert(options: {
  status: PermissionStatus
  isBuiltin: boolean
  isStepEditorOpen: boolean
  runUsesSavedVersion: boolean
}) {
  if (options.status === 'error' || options.runUsesSavedVersion) return true
  if (options.status !== 'read-only') return false
  // The step editor explains why its fields are locked, except for built-in workflows.
  return !options.isStepEditorOpen || options.isBuiltin
}

export function BuilderReadOnlyBanner({
  canEdit,
  isLoading,
  isBuiltin,
  hasBlockedStepTypes = false,
  isProjectScoped,
  permissionCheckError = false,
  onRetryPermissionCheck,
  runUsesSavedVersion = false,
  isStepEditorOpen = false,
}: BuilderReadOnlyBannerProps) {
  let title = 'You are viewing this workflow in read-only mode.'
  let description: ReactNode =
    'You do not have permission to edit this workflow. Contact your administrator to request access.'
  if (permissionCheckError) {
    title = 'Unable to check step-type permissions.'
    description = 'Authoring controls are disabled until step-type permissions can be checked.'
  } else if (isBuiltin) {
    title = 'This is a built-in workflow.'
    description = 'Built-in workflows cannot be modified.'
  } else if (hasBlockedStepTypes) {
    description = <StepTypeRestrictionDescription isProjectScoped={isProjectScoped} />
  }

  let status: PermissionStatus = canEdit ? 'editable' : 'read-only'
  if (isLoading) status = 'checking'
  if (permissionCheckError) status = 'error'
  // Built-in workflows lead with the built-in explanation, like the visible alert does.
  const readOnlyAnnouncement =
    hasBlockedStepTypes && !isBuiltin
      ? stepTypesReadOnlyAnnouncement(isProjectScoped)
      : 'Editing is unavailable. This workflow is read-only.'
  const announcement = usePermissionAnnouncement(status, readOnlyAnnouncement)
  const showAlert = shouldShowAlert({ status, isBuiltin, isStepEditorOpen, runUsesSavedVersion })
  if (runUsesSavedVersion && status === 'checking') {
    title = 'Checking editing permissions.'
    description = 'Authoring controls are disabled while permissions are checked.'
  }

  return (
    <>
      <span role="status" className="pf-v6-u-screen-reader">
        {announcement}
      </span>
      {showAlert && (
        <StackItem>
          <Alert
            variant={permissionCheckError ? 'danger' : 'info'}
            isInline
            title={title}
            actionLinks={
              permissionCheckError && onRetryPermissionCheck ? (
                <AlertActionLink onClick={onRetryPermissionCheck}>Retry permission check</AlertActionLink>
              ) : undefined
            }
          >
            {description}
            {runUsesSavedVersion && ' Run uses the last saved version.'}
          </Alert>
        </StackItem>
      )}
    </>
  )
}
