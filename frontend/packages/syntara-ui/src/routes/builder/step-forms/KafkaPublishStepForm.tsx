import { HelperText, HelperTextItem, Stack, StackItem } from '@patternfly/react-core'
import { use, useEffect, useMemo, type ReactNode } from 'react'

import { SynForm } from '../../../components/forms/SynForm'
import { SynTextAreaField } from '../../../components/forms/SynTextAreaField'
import { SynTextField } from '../../../components/forms/SynTextField'
import { useSynForm } from '../../../hooks/useSynForm'
import { StepEditorAutoSubmitContext, useRegisterAutoSubmit } from '../hooks/useStepEditorAutoSubmit'
import { useIsVersionView } from '../VersionViewContext'

import { KafkaPublishConnectionFields } from './KafkaPublishConnectionFields'
import { kafkaPublishFormSchema, type KafkaPublishFormData } from './kafkaPublishFormSchema'
import { KafkaPublishMessageFields } from './KafkaPublishMessageFields'
import { ActivityNameField } from './shared/ActivityNameField'
import { StepFormContainer } from './shared/StepFormContainer'
import { StepFormTabsLayout } from './shared/StepFormTabsLayout'
import { StepSettingsForm } from './shared/StepSettingsForm'

type KafkaPublishStepFormProps = {
  onSubmit: (data: KafkaPublishFormData) => void
  initialData?: Partial<KafkaPublishFormData>
  onHeaderContentChange?: (content: ReactNode | null) => void
  projectId?: string
}

function DeliveryGuidance() {
  return (
    <HelperText>
      <HelperTextItem>
        Kafka acknowledgment confirms broker receipt. Retries and reruns can publish another copy. Timeout or
        cancellation may leave delivery unconfirmed.
      </HelperTextItem>
    </HelperText>
  )
}

function KafkaPublishFields({ projectId }: Readonly<{ projectId?: string }>) {
  const readOnly = useIsVersionView()
  return (
    <Stack hasGutter>
      <StackItem>
        <KafkaPublishConnectionFields projectId={projectId} />
      </StackItem>
      <StackItem>
        <SynTextField
          name="topic"
          label="Target topic"
          fieldId="publish-topic"
          isRequired
          isDisabled={readOnly}
          hint="An existing topic. The destination is fixed for this workflow version."
        />
      </StackItem>
      <StackItem>
        <SynTextAreaField
          name="payload"
          label="JSON payload"
          fieldId="publish-payload"
          rows={6}
          isRequired
          isDisabled={readOnly}
          hint={
            'JSON value or ${trigger.payload} (declare trigger inputs). Quote strings. null is JSON null, not a tombstone. Arrays are one record. Templates can appear inside JSON.'
          }
        />
      </StackItem>
      <StackItem>
        <KafkaPublishMessageFields />
      </StackItem>
      <StackItem>
        <DeliveryGuidance />
      </StackItem>
    </Stack>
  )
}

export function KafkaPublishStepForm(props: Readonly<KafkaPublishStepFormProps>) {
  const { onHeaderContentChange } = props
  const form = useSynForm<KafkaPublishFormData>({
    schema: kafkaPublishFormSchema,
    mode: 'onChange',
    defaultValues: {
      name: '',
      integration_id: '',
      credential_id: '',
      credential_required: true,
      connection_ready: false,
      topic: '',
      payload: '{}',
      key: { encoding: 'null', value: '' },
      headers_mode: 'entries',
      headers: [],
      headers_template: '',
      settings: {},
      ...props.initialData,
    },
  })
  const autoSubmitRef = use(StepEditorAutoSubmitContext)
  useRegisterAutoSubmit(autoSubmitRef, form, props.onSubmit)
  const header = useMemo(
    () => (
      <ActivityNameField<KafkaPublishFormData>
        fieldId="publish-name"
        control={form.control}
        placeholder="Publish to Kafka"
        ariaLabel="Name"
      />
    ),
    [form.control]
  )
  useEffect(() => {
    onHeaderContentChange?.(header)
    return () => onHeaderContentChange?.(null)
  }, [header, onHeaderContentChange])
  return (
    <StepFormContainer formId="kafka-publish-step-form" onSubmit={form.handleSubmit(props.onSubmit)}>
      <SynForm form={form}>
        <StepFormTabsLayout
          parametersContent={<KafkaPublishFields projectId={props.projectId} />}
          settingsContent={
            <Stack hasGutter>
              <StackItem>
                <StepSettingsForm />
              </StackItem>
              <StackItem>
                <DeliveryGuidance />
              </StackItem>
            </Stack>
          }
        />
      </SynForm>
    </StepFormContainer>
  )
}
