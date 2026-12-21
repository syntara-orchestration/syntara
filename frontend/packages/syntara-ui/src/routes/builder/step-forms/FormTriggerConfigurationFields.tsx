import {
  Alert,
  Content,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Stack,
  StackItem,
  TextArea,
  Title,
} from '@patternfly/react-core'
import type { FormDefinition } from '@syntara/contracts'
import { useCallback, use, useMemo, useState } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'

import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { createEmptyFormDefinition } from '../../../components/forms/formFieldBuilder/createDefaultField'
import type { FormDefinitionFieldServerError } from '../../../components/forms/formFieldBuilder/formDefinitionFieldServerError'
import { SynFormFieldBuilder } from '../../../components/forms/SynFormFieldBuilder'
import { SynButton } from '../../../components/SynButton'
import {
  FORM_PREVIEW_INCOMPLETE_TOOLTIP,
  isFormDefinitionReadyForPreview,
} from '../../../forms/isFormDefinitionReadyForPreview'
import { useIsVersionView } from '../VersionViewContext'

import { FormPresentationOptionsSection } from './FormPresentationOptionsSection'
import { FormPromptPreviewModal } from './FormPromptPreviewModal'
import { stepHelp } from './shared/stepFieldHelp'
import stepFormStyles from './shared/stepFormStyles.module.css'
import {
  TriggerFormFieldBuilderCommitRefContext,
  type TriggerFormFieldBuilderCommitHandlers,
} from './triggerFormFieldBuilderCommitContext'
import type { TriggerFormData } from './triggerFormSchema'

type FormTriggerConfigurationFieldsProps = Readonly<{
  formDefinitionError?: { message?: string }
  serverFieldErrors?: ReadonlyArray<FormDefinitionFieldServerError>
}>

export function FormTriggerConfigurationFields({
  formDefinitionError,
  serverFieldErrors,
}: FormTriggerConfigurationFieldsProps) {
  const isVersionView = useIsVersionView()
  const { register, setValue, control } = useFormContext<TriggerFormData>()
  const builderCommitRef = use(TriggerFormFieldBuilderCommitRefContext)
  const formDefinition = useWatch({ control, name: 'form_definition' })
  const message = useWatch({ control, name: 'message' })
  const submitLabel = useWatch({ control, name: 'submit_label' })
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const registerBuilderCommit = useCallback(
    (handlers: TriggerFormFieldBuilderCommitHandlers | null) => {
      if (builderCommitRef) {
        builderCommitRef.current = handlers
      }
    },
    [builderCommitRef]
  )

  const resolvedDefinition = formDefinition ?? createEmptyFormDefinition()
  const previewReady = useMemo(() => isFormDefinitionReadyForPreview(resolvedDefinition), [resolvedDefinition])
  const previewBlocked = isVersionView || !previewReady

  return (
    <>
      <Stack hasGutter className={stepFormStyles.formTriggerParameters}>
        <StackItem>
          <Alert variant="info" isInline title="Form trigger" className={stepFormStyles.compactAlert}>
            <Content component="p">Collect structured input before the workflow runs.</Content>
          </Alert>
        </StackItem>
        <StackItem>
          <DisabledWithTooltip isDisabled={!isVersionView && !previewReady} content={FORM_PREVIEW_INCOMPLETE_TOOLTIP}>
            <SynButton
              variant="link"
              isInline
              className={stepFormStyles.previewFormLink}
              isAriaDisabled={previewBlocked}
              onClick={previewBlocked ? undefined : () => setIsPreviewOpen(true)}
            >
              Preview form
            </SynButton>
          </DisabledWithTooltip>
        </StackItem>
        <StackItem>
          <FormGroup label="Message" labelHelp={stepHelp.formPromptMessage} fieldId="form-trigger-message">
            <TextArea
              {...register('message')}
              id="form-trigger-message"
              placeholder="Please provide the details below to start this workflow"
              rows={3}
              isDisabled={isVersionView}
            />
          </FormGroup>
        </StackItem>
        <StackItem>
          <Title headingLevel="h3" size="md" id="form-trigger-form-fields">
            Form fields
          </Title>
        </StackItem>
        <StackItem>
          {formDefinitionError?.message ? (
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant="error">{formDefinitionError.message}</HelperTextItem>
              </HelperText>
            </FormHelperText>
          ) : null}
          <section data-testid="form-trigger-field-builder" aria-labelledby="form-trigger-form-fields">
            <SynFormFieldBuilder
              designOnly
              draftMode
              optionsMode="static-only"
              serverFieldErrors={serverFieldErrors}
              value={resolvedDefinition}
              onChange={(definition: FormDefinition) =>
                setValue('form_definition', definition, {
                  shouldDirty: true,
                  shouldValidate: false,
                })
              }
              registerCommit={registerBuilderCommit}
              isDisabled={isVersionView}
              previewSubmitLabel={submitLabel}
              previewDescription={message}
            />
          </section>
        </StackItem>
        <StackItem>
          <FormPresentationOptionsSection idPrefix="form-trigger" />
        </StackItem>
      </Stack>
      <FormPromptPreviewModal
        isOpen={isPreviewOpen}
        onClose={() => setIsPreviewOpen(false)}
        formDefinition={resolvedDefinition}
        message={message}
        submitLabel={submitLabel}
      />
    </>
  )
}
