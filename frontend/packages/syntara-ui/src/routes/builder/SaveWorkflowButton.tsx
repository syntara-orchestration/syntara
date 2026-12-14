import { Button, Icon, Timestamp, Tooltip, type ButtonProps } from '@patternfly/react-core'
import { RhUiSaveFillIcon } from '@patternfly/react-icons'
import type { ReactNode } from 'react'

import { toDisplayDate } from '../../utils/dateUtils'

import styles from './SaveWorkflowButton.module.css'

type SaveWorkflowButtonProps = Readonly<{
  isPending: boolean
  isDirty: boolean
  isNew: boolean
  lastSavedAt?: string | null
  onSave: () => void
  canEdit: boolean
  editTooltip: string
  /** Project-scoped can_i still in flight; keep focusable but block save. */
  isCheckingProjectPermissions?: boolean
  isStepEditorOpen?: boolean
  controlSize?: ButtonProps['size']
  /** Visible button label. Defaults to "Save". */
  label?: string
}>

export function SaveWorkflowButton({
  isPending,
  isDirty,
  isNew,
  lastSavedAt,
  onSave,
  canEdit,
  editTooltip,
  isCheckingProjectPermissions = false,
  isStepEditorOpen,
  controlSize,
  label = 'Save',
}: SaveWorkflowButtonProps) {
  const isDisabled = !canEdit || isCheckingProjectPermissions || isPending || (!isDirty && !isNew) || !!isStepEditorOpen
  const lastSavedDate = toDisplayDate(lastSavedAt)
  const lastSavedText = lastSavedDate ? (
    <>
      Last saved:{' '}
      <span className={styles.lastSavedTooltip}>
        <Timestamp date={lastSavedDate} dateFormat="medium" timeFormat="medium" />
      </span>
    </>
  ) : null

  // Classic header keeps the longer tooltip; QoL compact toolbar (`sm`) uses the short label.
  const cleanStateTooltip = controlSize === 'sm' ? label : 'Save workflow'

  let disabledTooltip: ReactNode
  if (!canEdit) {
    disabledTooltip = editTooltip
  } else if (isCheckingProjectPermissions) {
    disabledTooltip = 'Checking permissions for this project.'
  } else if (isStepEditorOpen && lastSavedText) {
    disabledTooltip = (
      <>
        Finish editing the current step before saving
        <br />
        {lastSavedText}
      </>
    )
  } else if (isStepEditorOpen) {
    disabledTooltip = 'Finish editing the current step before saving'
  } else {
    disabledTooltip = lastSavedText ?? cleanStateTooltip
  }

  const enabledTooltip = lastSavedText ?? cleanStateTooltip

  const button = (
    <Button
      size={controlSize}
      variant="plain"
      onClick={!isDisabled ? onSave : undefined}
      isLoading={isPending}
      isAriaDisabled={isDisabled}
      icon={
        <Icon isInline>
          <RhUiSaveFillIcon />
        </Icon>
      }
      iconPosition="start"
    >
      {isPending ? 'Saving...' : label}
    </Button>
  )

  // Keep a single Tooltip wrapper so pending/clean transitions do not remount the button tree.
  return (
    <Tooltip content={isDisabled ? disabledTooltip : enabledTooltip} position="bottom" enableFlip={false}>
      {button}
    </Tooltip>
  )
}
