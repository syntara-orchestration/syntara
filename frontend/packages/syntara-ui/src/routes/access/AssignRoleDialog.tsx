import { Form, Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core'
import { RhUiAddIcon } from '@patternfly/react-icons'

import { SynButton } from '../../components/SynButton'

import { AssignRoleFormBody } from './AssignRoleFormBody'
import { useAssignRoleDialog } from './useAssignRoleDialog'

type AssignRoleDialogProps = {
  canAssignSystem: boolean
  onClose: () => void
  onSuccess: () => void
}

export function AssignRoleDialog({ canAssignSystem, onClose, onSuccess }: Readonly<AssignRoleDialogProps>) {
  const { handleSubmit, onSubmit, handleClose, isPending, formBodyProps } = useAssignRoleDialog({
    onClose,
    onSuccess,
  })

  return (
    <Modal isOpen onClose={handleClose} variant="small">
      <ModalHeader title="Add Assignment" />
      <ModalBody>
        <Form id="assign-role-form" onSubmit={handleSubmit(onSubmit)}>
          <AssignRoleFormBody {...formBodyProps} canAssignSystem={canAssignSystem} />
        </Form>
      </ModalBody>
      <ModalFooter>
        <SynButton
          variant="primary"
          form="assign-role-form"
          type="submit"
          isDisabled={isPending}
          isLoading={isPending}
          icon={<RhUiAddIcon />}
        >
          Add assignment
        </SynButton>
        <SynButton variant="link" onClick={handleClose} isDisabled={isPending}>
          Cancel
        </SynButton>
      </ModalFooter>
    </Modal>
  )
}
