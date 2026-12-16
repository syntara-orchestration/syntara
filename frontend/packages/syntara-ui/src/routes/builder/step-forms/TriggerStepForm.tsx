import { TriggerTypeEnum } from '@syntara/contracts'
import type { FormEvent, ReactNode } from 'react'
import { use, useCallback, useMemo, useRef, useState } from 'react'
import { useWatch } from 'react-hook-form'

import { SynForm } from '../../../components/forms/SynForm'
import { SynErrorState } from '../../../components/states/SynErrorState'
import { useSynForm } from '../../../hooks/useSynForm'
import { detachPromise } from '../../../utils/detachPromise'
import { useEffectiveFormDefinitionServerValidationErrors } from '../hooks/useEffectiveFormDefinitionServerValidationErrors'
import { StepEditorAutoSubmitContext, useRegisterAutoSubmit } from '../hooks/useStepEditorAutoSubmit'

import { buildTriggerFormDefaults } from './buildTriggerFormDefaults'
import { KafkaSubscribeFormProvider } from './KafkaSubscribeFormProvider'
import { KafkaSubscribeResourceContext } from './kafkaSubscribeResourceContext'
import { StepFormContainer } from './shared/StepFormContainer'
import stepFormStyles from './shared/stepFormStyles.module.css'
import {
  TriggerFormFieldBuilderCommitRefContext,
  type TriggerFormFieldBuilderCommitHandlers,
} from './triggerFormFieldBuilderCommitContext'
import { TriggerFormFields } from './TriggerFormFields'
import { triggerFormSchema, type TriggerFormData } from './triggerFormSchema'
import { useApplyServerValidationToTriggerForm } from './useApplyServerValidationToTriggerForm'
import { useFormDefinitionFieldServerErrors } from './useFormDefinitionBuilderServerFieldErrors'
import { kafkaResourceErrors } from './useKafkaSubscribeResources'
import { useTriggerFormSubmit } from './useTriggerFormSubmit'

type TriggerStepFormProps = Readonly<{
  kafkaTriggerId?: string
  onSubmit: (data: TriggerFormData) => void
  initialData?: Partial<TriggerFormData>
  workflowId?: string | null
  projectId?: string
  onHeaderContentChange?: (content: ReactNode | null) => void
  serverValidationErrors?: ReadonlyArray<{ fieldPath?: string | null; message: string }>
}>

// ── Execution conflict policy options ────────────────────────────────────

export function TriggerStepForm(props: TriggerStepFormProps) {
  const content = <TriggerStepFormContent {...props} />
  return props.initialData?.triggerType === TriggerTypeEnum.EVENT_SUBSCRIBE ? (
    <KafkaSubscribeFormProvider projectId={props.projectId}>{content}</KafkaSubscribeFormProvider>
  ) : (
    content
  )
}

function TriggerStepFormContent({
  onSubmit,
  initialData,
  onHeaderContentChange,
  serverValidationErrors,
  kafkaTriggerId,
  workflowId,
  projectId,
}: TriggerStepFormProps) {
  const resources = use(KafkaSubscribeResourceContext)
  const schema = useMemo(
    () =>
      triggerFormSchema.superRefine((data, ctx) => {
        if (!resources) return
        for (const [field, message] of Object.entries(kafkaResourceErrors(data, resources))) {
          ctx.addIssue({ code: 'custom', path: [field], message })
        }
      }),
    [resources]
  )
  const [defaultValues] = useState<TriggerFormData>(() => buildTriggerFormDefaults(initialData))
  const builderHandlersRef = useRef<TriggerFormFieldBuilderCommitHandlers | null>(null)

  const form = useSynForm({
    schema,
    defaultValues,
    mode: defaultValues.triggerType === TriggerTypeEnum.EVENT_SUBSCRIBE ? 'onBlur' : undefined,
  })

  const triggerType = useWatch({ control: form.control, name: 'triggerType' })
  const formDefinition = useWatch({ control: form.control, name: 'form_definition' })
  const readPreparedFormDefinition = useCallback(() => builderHandlersRef.current?.readPreparedDefinition(), [])
  const effectiveServerValidationErrors = useEffectiveFormDefinitionServerValidationErrors(
    formDefinition,
    serverValidationErrors,
    {
      applyFormDefinitionValidityCheck: triggerType === TriggerTypeEnum.FORM_TRIGGER,
      readPreparedDefinition: readPreparedFormDefinition,
    }
  )

  const formDefinitionFieldErrors = useFormDefinitionFieldServerErrors(
    formDefinition,
    effectiveServerValidationErrors,
    readPreparedFormDefinition
  )

  useApplyServerValidationToTriggerForm(form, effectiveServerValidationErrors)

  const {
    formState: { errors },
  } = form

  const syncFormDefinitionFromBuilder = useCallback(() => {
    const handlers = builderHandlersRef.current
    if (!handlers) {
      return
    }
    handlers.flush()
    const prepared = handlers.readPreparedDefinition()
    form.setValue('form_definition', prepared, { shouldDirty: true, shouldValidate: false })
  }, [form])

  const groupUpdate = useTriggerFormSubmit({
    schema,
    workflowId,
    triggerId: kafkaTriggerId,
    onSubmit,
  })
  const handleSubmit = groupUpdate.submit

  const submitWithFlush = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      syncFormDefinitionFromBuilder()
      detachPromise(form.handleSubmit(handleSubmit, () => handleSubmit(form.getValues()))(event))
    },
    [form, handleSubmit, syncFormDefinitionFromBuilder]
  )

  const autoSubmitRef = use(StepEditorAutoSubmitContext)
  useRegisterAutoSubmit(autoSubmitRef, form, handleSubmit, {
    allowIncomplete: true,
    beforeSubmit: syncFormDefinitionFromBuilder,
  })

  return (
    <TriggerFormFieldBuilderCommitRefContext.Provider value={builderHandlersRef}>
      <StepFormContainer formId="trigger-step-form" onSubmit={submitWithFlush}>
        <SynForm form={form}>
          {groupUpdate.isError && (
            <SynErrorState
              title="Unable to check published consumer groups"
              message={groupUpdate.error}
              onRetry={() => detachPromise(handleSubmit(form.getValues()))}
            />
          )}
          <fieldset disabled={groupUpdate.isPending} className={stepFormStyles.disabledFieldset}>
            <TriggerFormFields
              kafkaTriggerId={kafkaTriggerId}
              workflowId={workflowId}
              projectId={projectId}
              onHeaderContentChange={onHeaderContentChange}
              validationErrors={errors}
              formDefinitionFieldErrors={formDefinitionFieldErrors}
            />
          </fieldset>
        </SynForm>
      </StepFormContainer>
    </TriggerFormFieldBuilderCommitRefContext.Provider>
  )
}
