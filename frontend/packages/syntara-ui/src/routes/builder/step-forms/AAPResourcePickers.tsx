import { Button, FormHelperText, HelperText, HelperTextItem, StackItem } from '@patternfly/react-core'
import { useCallback, useEffect } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'
import { isValidAAPTemplateURL } from '../../../utils/urlValidation'

import { clearJobTemplatePromptOverrides } from './aapFormHelpers'
import type { AAPJobTemplateFormData } from './aapJobTemplateSchema'
import { getAAPSelectionStaleness } from './aapSelectionStaleness'
import { AAPTypeaheadSelect } from './AAPTypeaheadSelect'
import { AAPErrorAlert } from './shared/AAPErrorAlert'
import { stepHelp } from './shared/stepFieldHelp'
import { AAP_CREDENTIAL_REQUIRED_HINT } from './shared/stepFieldHelpText'

type AAPResourcePickersProps = {
  readonly browser: ReturnType<typeof useAAPBrowser>
}

export function AAPResourcePickers({ browser }: AAPResourcePickersProps) {
  const { setValue, reset, getValues, control } = useFormContext<AAPJobTemplateFormData>()

  const {
    organizations,
    jobTemplates,
    selectOrganization,
    selectJobTemplate,
    searchOrganizations,
    searchJobTemplates,
    loadingOrgs,
    loadingTemplates,
    isActive,
    error: browserError,
    retryAll,
  } = browser

  const orgOptions = organizations.map((org) => ({ value: org.name, label: org.name }))
  const templateOptions = jobTemplates.map((t) => ({
    value: t.name,
    label: t.name,
    description: t.description ?? undefined,
  }))

  /**
   * Clear all prompt-on-launch field overrides.
   * Called when organization or template changes to reset user-provided values.
   * Uses reset() to batch updates and avoid unnecessary re-renders.
   */
  const clearPromptOverrides = useCallback(() => {
    clearJobTemplatePromptOverrides(getValues, reset)
  }, [getValues, reset])

  const organizationName = useWatch({ control, name: 'organization_name' })
  const templateName = useWatch({ control, name: 'job_template_name' })

  // Drop selections the currently loaded lists no longer offer (for example
  // after a credential switch); selections that remain visible are retained
  const staleness = getAAPSelectionStaleness(browser, {
    selectedOrganization: organizationName || undefined,
    selectedTemplateName: templateName || undefined,
  })

  useEffect(() => {
    if (staleness.organization) {
      setValue('organization_name', '')
      setValue('job_template_name', '')
      setValue('job_template_id', undefined)
      clearPromptOverrides()
    } else if (staleness.template) {
      setValue('job_template_name', '')
      setValue('job_template_id', undefined)
      clearPromptOverrides()
    }
  }, [staleness.organization, staleness.template, setValue, clearPromptOverrides])

  return (
    <>
      <StackItem>
        <SynFormField<AAPJobTemplateFormData, 'organization_name'>
          name="organization_name"
          label="Organization"
          labelHelp={stepHelp.aapOrganization}
          isRequired
          fieldId="aap-organization"
          hint={isActive ? 'AAP organization to browse resources from' : AAP_CREDENTIAL_REQUIRED_HINT}
        >
          {({ field, fieldState }) => (
            <AAPTypeaheadSelect
              id="aap-organization"
              ariaLabel="Organization"
              options={orgOptions}
              selected={field.value ?? ''}
              onChange={(value) => {
                field.onChange(value)
                selectOrganization(value)
                setValue('job_template_name', '')
                setValue('job_template_id', undefined)
                clearPromptOverrides()
              }}
              onSearchChange={searchOrganizations}
              placeholder="Select an organization"
              isLoading={loadingOrgs}
              isDisabled={!isActive}
              hasError={!!fieldState.error}
            />
          )}
        </SynFormField>
      </StackItem>

      <StackItem>
        <SynFormField<AAPJobTemplateFormData, 'job_template_name'>
          name="job_template_name"
          label="Job template"
          labelHelp={stepHelp.aapJobTemplate}
          isRequired
          fieldId="aap-jobTemplate"
          hint="AAP job template to launch"
        >
          {({ field, fieldState }) => (
            <AAPTypeaheadSelect
              id="aap-jobTemplate"
              ariaLabel="Job template"
              options={templateOptions}
              selected={field.value ?? ''}
              onChange={(value) => {
                field.onChange(value)
                const selected = jobTemplates.find((t) => t.name === value)
                setValue('job_template_id', selected?.id)
                selectJobTemplate(selected?.id)
                clearPromptOverrides()
              }}
              onSearchChange={searchJobTemplates}
              placeholder="Select a job template"
              isLoading={loadingTemplates}
              isDisabled={!isActive}
              hasError={!!fieldState.error}
            />
          )}
        </SynFormField>
        {browser.templateDetail?.url && isValidAAPTemplateURL(browser.templateDetail.url) && (
          <FormHelperText>
            <HelperText>
              <HelperTextItem>
                <Button
                  variant="link"
                  component="a"
                  href={browser.templateDetail.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  isInline
                >
                  View job template in AAP
                </Button>
              </HelperTextItem>
            </HelperText>
          </FormHelperText>
        )}
      </StackItem>

      <AAPErrorAlert error={browserError} onRetry={retryAll} />
    </>
  )
}
