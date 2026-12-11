import type { ReactElement } from 'react'

import { useDialogState } from '../../hooks/useDialogState'

import { PublishWorkflowDialog } from './PublishWorkflowDialog'

export type BuilderPublishDialogControls = Readonly<{
  openPublishDialog: () => void
  publishWorkflowDialog: ReactElement
}>

type UseBuilderPublishWorkflowDialogParams = Readonly<{
  isPublishing: boolean
  onPublish: (publishName?: string, description?: string, onSettled?: () => void) => void
}>

export function useBuilderPublishWorkflowDialog({
  isPublishing,
  onPublish,
}: UseBuilderPublishWorkflowDialogParams): BuilderPublishDialogControls {
  const publishDialog = useDialogState<true>()

  const publishWorkflowDialog = (
    <PublishWorkflowDialog
      isOpen={publishDialog.isOpen}
      isPublishing={isPublishing}
      onClose={publishDialog.close}
      onPublish={(publishName, description) => {
        onPublish(publishName, description, publishDialog.close)
      }}
    />
  )

  return {
    openPublishDialog: () => publishDialog.open(true),
    publishWorkflowDialog,
  }
}
