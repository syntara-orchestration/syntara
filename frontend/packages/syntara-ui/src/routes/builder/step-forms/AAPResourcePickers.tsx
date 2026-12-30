import { Button, FormHelperText, HelperText, HelperTextItem, StackItem } from '@patternfly/react-core'
import { useCallback } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'
import { isValidAAPTemplateURL } from '../../../utils/urlValidation'

import { clearJobTemplatePromptOverrides } from './aapFormHelpers'
import type { AAPJobTemplateFormData } from './aapJobTemplateSchema'
import { AAPOrganizationSelectField } from './AAPOrganizationSelectField'
import { AAPTypeaheadSelect } from './AAPTypeaheadSelect'
import { AAPErrorAlert } from './shared/AAPErrorAlert'
import { stepHelp } from './shared/stepFieldHelp'
import { AAP_CREDENTIAL_REQUIRED_HINT } from './shared/stepFieldHelpText'
import { useAAPSelectionReconciliation } from './useAAPSelectionReconciliation'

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

  /**
   * Clear a stale organization selection. Also resets the browser's internal
   * scope so the template list stops filtering by the cleared organization
   * and the template detail query stops tracking the cleared template id
   * under the new credential.
   */
  const clearStaleOrganization = useCallback(() => {
    setValue('organization_name', '')
    setValue('job_template_name', '')
    setValue('job_template_id', undefined)
    selectOrganization('')
    clearPromptOverrides()
  }, [setValue, selectOrganization, clearPromptOverrides])

  /** Clear a stale template selection and the browser's tracked template id. */
  const clearStaleTemplate = useCallback(() => {
    setValue('job_template_name', '')
    setValue('job_template_id', undefined)
    selectJobTemplate(undefined)
    clearPromptOverrides()
  }, [setValue, selectJobTemplate, clearPromptOverrides])

  // Drop selections the new credential binding no longer offers (in the read-only
  // version view, never). The binding is reconciled once; list refreshes under
  // the same binding never wipe a selection.
  useAAPSelectionReconciliation(browser, {
    selectedOrganization: organizationName || undefined,
    selectedTemplateName: templateName || undefined,
    onStaleOrganization: clearStaleOrganization,
    onStaleTemplate: clearStaleTemplate,
  })

  return (
    <>
      <AAPOrganizationSelectField
        fieldId="aap-organization"
        organizations={organizations}
        isLoading={loadingOrgs}
        isActive={isActive}
        onSearch={searchOrganizations}
        onOrganizationChange={(value) => {
          selectOrganization(value)
          setValue('job_template_name', '')
          setValue('job_template_id', undefined)
          clearPromptOverrides()
        }}
      />

      <StackItem>
        <SynFormField<AAPJobTemplateFormData, 'job_template_name'>
          name="job_template_name"
          label="Job template"
          labelHelp={stepHelp.aapJobTemplate}
          isRequired
          fieldId="aap-jobTemplate"
          hint={isActive ? 'AAP job template to launch' : AAP_CREDENTIAL_REQUIRED_HINT}
        >
          {({ field, fieldState, describedBy }) => (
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
              describedBy={describedBy}
              hasError={!!fieldState.error}
            />
          )}
        </SynFormField>
        {browser.templateResolutionStatus === 'notFound' && (
          <FormHelperText>
            <HelperText>
              <HelperTextItem variant="warning">
                No job template with this name was found in the selected organization. Check the name or pick a template
                from the list.
              </HelperTextItem>
            </HelperText>
          </FormHelperText>
        )}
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
