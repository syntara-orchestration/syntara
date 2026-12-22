import { Alert, Button, FormGroup, FormHelperText, HelperText, HelperTextItem, StackItem } from '@patternfly/react-core'
import { RhUiErrorIcon } from '@patternfly/react-icons'
import { useState } from 'react'
import { useFormContext, useFormState, useWatch } from 'react-hook-form'

import { FormFieldError } from '../../../components/FormFieldError'
import { LLMCredentialStatus } from '../components/LLMCredentialStatus'
import { LLMModelSelector, type LLMModelSelection } from '../components/LLMModelSelector'

import type { AIAgentFormData } from './aiAgentFormSchema'
import { stepHelp } from './shared/stepFieldHelp'
import { AI_MODEL_HELP } from './shared/stepFieldHelpText'

export function ToolsLoadError({ onRetry }: Readonly<{ onRetry: () => void }>) {
  return (
    <FormHelperText>
      <HelperText>
        <HelperTextItem variant="error" icon={<RhUiErrorIcon />}>
          Failed to load tools or integrations.{' '}
          <Button variant="link" isInline onClick={onRetry}>
            Retry
          </Button>
        </HelperTextItem>
      </HelperText>
    </FormHelperText>
  )
}

type LLMSectionProps = Readonly<{ isVersionView: boolean; projectId?: string }>

const CREDENTIAL_FIELD_ERROR_ID = 'agent-credential-error'

export function LLMSection({ isVersionView, projectId }: LLMSectionProps) {
  const { control, setValue } = useFormContext<AIAgentFormData>()
  const { errors } = useFormState({ control })
  const [staleModelWarning, setStaleModelWarning] = useState('')
  const credentialError = errors.credential_id?.message

  // useWatch fires synchronously in the same render as setValue — avoids the stale
  // closure bug that Controller's render prop had when llm_model_id and credential_id
  // were updated in the same event handler.
  const [watchedLlmModelId, watchedCredentialId] = useWatch({
    control,
    name: ['llm_model_id', 'credential_id'],
  })

  const selection: LLMModelSelection | undefined = watchedLlmModelId ? { llm_model_id: watchedLlmModelId } : undefined

  return (
    <>
      <StackItem>
        <LLMModelSelector
          value={selection}
          onChange={(newSelection) => {
            setValue('llm_model_id', newSelection?.llm_model_id ?? '', { shouldDirty: true })
            if (!newSelection) setValue('credential_id', undefined, { shouldDirty: true })
            setStaleModelWarning('')
          }}
          onStaleDetected={() => {
            setValue('llm_model_id', '', { shouldDirty: true })
            setValue('credential_id', undefined, { shouldDirty: true })
            setStaleModelWarning(
              'The previously selected model is no longer available in this project. Select a new model.'
            )
          }}
          isDisabled={isVersionView}
          projectId={projectId}
          helpText={AI_MODEL_HELP}
        />
      </StackItem>
      {staleModelWarning && (
        <StackItem>
          <Alert variant="warning" isInline isPlain title={staleModelWarning} />
        </StackItem>
      )}
      <StackItem>
        <FormGroup label="Credential" isRequired labelHelp={stepHelp.aiCredential} fieldId="agent-credential">
          {watchedLlmModelId ? (
            <LLMCredentialStatus
              modelSelected
              credentialId={watchedCredentialId}
              onChange={(credentialId) =>
                setValue('credential_id', credentialId, { shouldDirty: true, shouldValidate: true })
              }
              isDisabled={isVersionView}
              projectId={projectId}
              errorMessage={credentialError}
              fieldDescribedBy={credentialError ? CREDENTIAL_FIELD_ERROR_ID : undefined}
            />
          ) : (
            <FormHelperText>
              <HelperText>
                <HelperTextItem>Select a model to configure the LLM credential.</HelperTextItem>
              </HelperText>
            </FormHelperText>
          )}
          <FormFieldError id={CREDENTIAL_FIELD_ERROR_ID} message={credentialError} />
        </FormGroup>
      </StackItem>
    </>
  )
}

export const NO_PROJECT_MESSAGE = 'Select a project in the workflow builder header to upload context files.'
