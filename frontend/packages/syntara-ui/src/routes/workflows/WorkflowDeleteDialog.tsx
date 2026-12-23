import { Content } from '@patternfly/react-core'
import { useId } from 'react'

import { SynConfirmationDialog } from '../../components/dialogs/SynConfirmationDialog'

const DELETE_WORKFLOW_ACK_LABEL =
  'I understand this workflow and its run history will be permanently deleted. I must wait for active runs to complete or cancel them before deleting the workflow.'

export type WorkflowDeleteDialogProps = Readonly<{
  isOpen: boolean
  workflowName: string
  onClose: () => void
  onConfirm: () => void
  confirmLoading?: boolean
  'aria-labelledby'?: string
  'aria-describedby'?: string
}>

/**
 * Delete confirmation for a workflow — shared by the workflows list and the builder.
 */
export function WorkflowDeleteDialog({
  isOpen,
  workflowName,
  onClose,
  onConfirm,
  confirmLoading,
  'aria-labelledby': ariaLabelledby,
  'aria-describedby': ariaDescribedby,
}: WorkflowDeleteDialogProps) {
  const ackCheckboxId = useId()

  return (
    <SynConfirmationDialog
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={onConfirm}
      title="Delete workflow?"
      confirmLabel="Delete workflow"
      confirmVariant="danger"
      titleIconVariant="warning"
      confirmLoading={confirmLoading}
      aria-labelledby={ariaLabelledby}
      aria-describedby={ariaDescribedby}
      destructiveAcknowledgement={{
        checkboxId: ackCheckboxId,
        label: DELETE_WORKFLOW_ACK_LABEL,
      }}
    >
      <Content component="p">
        The workflow <strong>{workflowName}</strong> and its run history will be permanently deleted. This action cannot
        be undone. Deletion cannot proceed while runs are in progress. Wait for active runs to complete or cancel them
        first.
      </Content>
    </SynConfirmationDialog>
  )
}
