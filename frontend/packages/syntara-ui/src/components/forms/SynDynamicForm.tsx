import { Content, ContentVariants, Form, Stack, StackItem } from '@patternfly/react-core'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'

import { validateFormDefinitionDefaults, validateFormSubmission } from '../../forms/formSubmissionValidation'
import type { FormSubmissionInput } from '../../forms/formTypes'
import { FormDataValidationError, FormDefinitionValidationError } from '../../forms/formValidationErrors'
import { detachPromise } from '../../utils/detachPromise'
import { DisabledWithTooltip } from '../DisabledWithTooltip'
import { SynErrorState } from '../states/SynErrorState'
import { SynButton } from '../SynButton'

import { applyValidationErrors } from './dynamicForm/applyValidationErrors'
import { buildDefaultValues } from './dynamicForm/buildDefaultValues'
import { SynDynamicFormField } from './dynamicForm/SynDynamicFormField'
import styles from './SynDynamicForm.module.css'
import type { SynDynamicFormProps } from './SynDynamicForm.types'
import { SynForm } from './SynForm'

function formResetKey(definition: SynDynamicFormProps['definition'], initialValues?: FormSubmissionInput): string {
  return `${JSON.stringify(definition)}\0${JSON.stringify(initialValues ?? null)}`
}

/**
 * Renders a form step / workflow form from a backend {@link FormDefinition}.
 * File upload fields are not supported yet (deferred until schema and backend support land).
 */
export function SynDynamicForm({
  definition,
  description,
  initialValues,
  isDisabled = false,
  isLoading = false,
  resolveDynamicOptions,
  onSubmit,
  onValidationError,
  submitLabel = 'Submit',
  isReadOnly = false,
  disabledFieldTooltip,
  hideSubmitButton = false,
  showSubmitWhenReadOnly = false,
  id,
  'data-testid': dataTestId,
  textAreaControlClassName,
}: Readonly<SynDynamicFormProps>) {
  const definitionError = useMemo(() => {
    try {
      validateFormDefinitionDefaults(definition)
      return null
    } catch (error) {
      if (error instanceof FormDefinitionValidationError) {
        return error
      }
      throw error
    }
  }, [definition])

  const defaultValues = useMemo(() => buildDefaultValues(definition, initialValues), [definition, initialValues])

  const form = useForm<FormSubmissionInput>({ defaultValues, mode: 'onSubmit' })
  const { handleSubmit, reset, setError } = form
  const [isSubmitting, setIsSubmitting] = useState(false)

  const lastResetKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const nextKey = formResetKey(definition, initialValues)
    if (lastResetKeyRef.current === nextKey) {
      return
    }
    lastResetKeyRef.current = nextKey
    reset(buildDefaultValues(definition, initialValues))
  }, [definition, initialValues, reset])

  if (definitionError) {
    const message = definitionError.errors.map((err) => `${err.label}: ${err.message}`).join(' ')
    return (
      <div data-testid="syn-dynamic-form-config-error">
        <SynErrorState title="Invalid form configuration" message={message} />
      </div>
    )
  }

  const fieldsDisabled = isDisabled || isReadOnly || isLoading || isSubmitting
  const showFieldTooltip = Boolean(disabledFieldTooltip) && fieldsDisabled && (isReadOnly || isDisabled)

  const onFormSubmit = async (raw: FormSubmissionInput) => {
    try {
      const cleaned = validateFormSubmission(definition, raw)
      setIsSubmitting(true)
      await onSubmit(cleaned)
    } catch (error) {
      if (error instanceof FormDataValidationError) {
        applyValidationErrors(setError, error.errors)
        onValidationError?.(error.errors)
        return
      }
      throw error
    } finally {
      setIsSubmitting(false)
    }
  }

  const showSubmit = !hideSubmitButton && (!isReadOnly || showSubmitWhenReadOnly)

  return (
    <Form id={id} data-testid={dataTestId} onSubmit={handleSubmit((values) => detachPromise(onFormSubmit(values)))}>
      <Stack hasGutter>
        {description ? (
          <StackItem>
            <Content component={ContentVariants.p}>{description}</Content>
          </StackItem>
        ) : null}
        <StackItem>
          <SynForm form={form}>
            <Stack hasGutter>
              {definition.fields.map((field) => {
                const fieldControl = (
                  <SynDynamicFormField
                    field={field}
                    isDisabled={fieldsDisabled}
                    resolveDynamicOptions={resolveDynamicOptions}
                    textAreaControlClassName={textAreaControlClassName}
                  />
                )
                return (
                  <StackItem key={field.value_name}>
                    {showFieldTooltip ? (
                      <DisabledWithTooltip isDisabled content={disabledFieldTooltip}>
                        <span className={styles.disabledFieldWrap}>{fieldControl}</span>
                      </DisabledWithTooltip>
                    ) : (
                      fieldControl
                    )}
                  </StackItem>
                )
              })}
            </Stack>
          </SynForm>
        </StackItem>
        {showSubmit ? (
          <StackItem>
            <SynButton
              type="submit"
              variant="primary"
              isDisabled={fieldsDisabled}
              isLoading={isLoading || isSubmitting}
            >
              {submitLabel}
            </SynButton>
          </StackItem>
        ) : null}
      </Stack>
    </Form>
  )
}
