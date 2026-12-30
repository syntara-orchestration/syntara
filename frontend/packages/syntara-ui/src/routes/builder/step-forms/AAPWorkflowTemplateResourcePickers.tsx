import { Button, FormHelperText, HelperText, HelperTextItem, StackItem } from '@patternfly/react-core'
import { useCallback } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'
import { isValidAAPTemplateURL } from '../../../utils/urlValidation'

import { AAPOrganizationSelectField } from './AAPOrganizationSelectField'
import { AAPTypeaheadSelect } from './AAPTypeaheadSelect'
import type { AAPWorkflowTemplateFormData } from './aapWorkflowTemplateSchema'
import { AAPErrorAlert } from './shared/AAPErrorAlert'
import { stepHelp } from './shared/stepFieldHelp'
import { AAP_CREDENTIAL_REQUIRED_HINT } from './shared/stepFieldHelpText'
import { useAAPSelectionReconciliation } from './useAAPSelectionReconciliation'

type AAPWorkflowTemplateResourcePickersProps = {
  readonly browser: ReturnType<typeof useAAPBrowser>
}

export function AAPWorkflowTemplateResourcePickers({ browser }: AAPWorkflowTemplateResourcePickersProps) {
  const { setValue, control } = useFormContext<AAPWorkflowTemplateFormData>()

  const {
    organizations,
    workflowTemplates,
    selectOrganization,
    selectTemplate,
    searchOrganizations,
    searchTemplates,
    loadingOrgs,
    loadingTemplates,
    isActive,
    workflowTemplateDetail,
    error: browserError,
    retryAll,
  } = browser

  const templateOptions = workflowTemplates.map((template) => ({
    value: template.name,
    label: template.name,
    description:
      'description' in template && typeof template.description === 'string' && template.description.length > 0
        ? template.description
        : undefined,
  }))

  const clearPromptOverrides = useCallback(() => {
    setValue('inventory_name', '')
    setValue('inventory_id', undefined)
    setValue('extra_vars', '')
    setValue('limit', '')
    setValue('scm_branch', '')
    setValue('tags', '')
    setValue('skip_tags', '')
    setValue('labels', [])
  }, [setValue])

  const organizationName = useWatch({ control, name: 'organization_name' })
  const templateName = useWatch({ control, name: 'workflow_job_template_name' })

  /**
   * Clear a stale organization selection. Also resets the browser's internal
   * scope so the template list stops filtering by the cleared organization
   * and the template detail query stops tracking the cleared template id
   * under the new credential.
   */
  const clearStaleOrganization = useCallback(() => {
    setValue('organization_name', '')
    setValue('workflow_job_template_name', '')
    setValue('workflow_job_template_id', undefined)
    selectOrganization('')
    clearPromptOverrides()
  }, [setValue, selectOrganization, clearPromptOverrides])

  /** Clear a stale template selection and the browser's tracked template id. */
  const clearStaleTemplate = useCallback(() => {
    setValue('workflow_job_template_name', '')
    setValue('workflow_job_template_id', undefined)
    selectTemplate(undefined)
    clearPromptOverrides()
  }, [setValue, selectTemplate, clearPromptOverrides])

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
        fieldId="aap-wf-organization"
        organizations={organizations}
        isLoading={loadingOrgs}
        isActive={isActive}
        onSearch={searchOrganizations}
        onOrganizationChange={(value) => {
          selectOrganization(value)
          setValue('workflow_job_template_name', '')
          setValue('workflow_job_template_id', undefined)
          clearPromptOverrides()
        }}
      />

      <StackItem>
        <SynFormField<AAPWorkflowTemplateFormData, 'workflow_job_template_name'>
          name="workflow_job_template_name"
          label="Workflow template"
          labelHelp={stepHelp.aapWorkflowTemplate}
          isRequired
          fieldId="aap-wf-workflowTemplate"
          hint={isActive ? 'AAP workflow template to launch' : AAP_CREDENTIAL_REQUIRED_HINT}
        >
          {({ field, fieldState, describedBy }) => (
            <AAPTypeaheadSelect
              id="aap-wf-workflowTemplate"
              ariaLabel="Workflow template"
              options={templateOptions}
              selected={field.value ?? ''}
              onChange={(value) => {
                field.onChange(value)
                const selected = workflowTemplates.find((t) => t.name === value)
                setValue('workflow_job_template_id', selected?.id)
                selectTemplate(selected?.id)
                clearPromptOverrides()
              }}
              onSearchChange={searchTemplates}
              placeholder="Select a workflow template"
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
                No workflow template with this name was found in the selected organization. Check the name or pick a
                template from the list.
              </HelperTextItem>
            </HelperText>
          </FormHelperText>
        )}
        {workflowTemplateDetail?.url && isValidAAPTemplateURL(workflowTemplateDetail.url) && (
          <FormHelperText>
            <HelperText>
              <HelperTextItem>
                <Button variant="link" component="a" href={workflowTemplateDetail.url} target="_blank" isInline>
                  View workflow template in AAP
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
