import { ActivityTypeEnum, type Activity } from '@syntara/contracts'
import type { ReactNode } from 'react'

import { SynErrorState } from '../../../components/states/SynErrorState'
import { getActivityMetadata, useWorkflowStoreActions } from '../../../stores/useWorkflowStore'
import {
  buildKafkaPublishDraft,
  kafkaPublishInitialFields,
  kafkaPublishParametersSchema,
} from '../step-forms/kafkaPublishFormSchema'
import { KafkaPublishStepForm } from '../step-forms/KafkaPublishStepForm'

export function KafkaPublishStepDetails({
  taskData,
  onClose,
  onHeaderContentChange,
  projectId,
}: Readonly<{
  taskData: Activity
  onClose: () => void
  onHeaderContentChange?: (content: ReactNode | null) => void
  projectId?: string
}>) {
  const { updateActivity } = useWorkflowStoreActions()
  const parameters = kafkaPublishParametersSchema.safeParse(taskData.parameters)
  if (!parameters.success) {
    return (
      <SynErrorState
        title="Invalid Kafka Publish configuration"
        message="The saved parameters do not match the Kafka Publish contract. Correct the configuration in the workflow definition."
      />
    )
  }
  return (
    <KafkaPublishStepForm
      key={taskData.id}
      projectId={projectId}
      onHeaderContentChange={onHeaderContentChange}
      initialData={{
        name: taskData.name ?? '',
        ...kafkaPublishInitialFields(parameters.data, getActivityMetadata(taskData)),
        settings: taskData.settings ?? {},
      }}
      onSubmit={(data) => {
        updateActivity(taskData.id, {
          ...taskData,
          type: ActivityTypeEnum.KAFKA_PUBLISH,
          name: data.name,
          ...buildKafkaPublishDraft(data, getActivityMetadata(taskData)),
          settings: {
            ...data.settings,
            ...(taskData.settings?.disabled !== undefined && { disabled: taskData.settings.disabled }),
          },
        })
        onClose()
      }}
    />
  )
}
