import { ActivityTypeEnum } from '@syntara/contracts'

import KafkaIcon from '../../../../assets/kafka.svg?react'
import { RegistryStepId } from '../../../../constants/registryStepIds'
import { useWorkflowStore } from '../../../../stores/useWorkflowStore'
import { buildKafkaPublishParameters, type KafkaPublishFormData } from '../../step-forms/kafkaPublishFormSchema'
import { KafkaPublishStepForm } from '../../step-forms/KafkaPublishStepForm'
import { buildNamedActivity } from '../../utils/stepCreationHelpers'
import { StepRegistry } from '../StepRegistry'

export default function registerKafkaPublishStep() {
  StepRegistry.register<KafkaPublishFormData>({
    id: ActivityTypeEnum.KAFKA_PUBLISH,
    label: 'Kafka Publish',
    icon: KafkaIcon,
    category: 'action',
    parentId: RegistryStepId.ACTION,
    description: 'Publish a structured message to a Kafka topic.',
    keywords: ['kafka', 'publish', 'message', 'json'],
    order: 0,
    formComponent: KafkaPublishStepForm,
    enabled: true,
    onSubmit: (data, onSuccess, onError) => {
      try {
        const { activityId, activity } = buildNamedActivity('Publish to Kafka', data.name, (id, name) => ({
          id,
          name,
          type: ActivityTypeEnum.KAFKA_PUBLISH,
          parameters: buildKafkaPublishParameters(data),
          settings: data.settings,
        }))
        useWorkflowStore.getState().addActivity(activity)
        onSuccess(activityId)
      } catch {
        onError('Failed to add Kafka Publish. Check the action configuration.')
      }
    },
  })
}
