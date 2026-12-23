import { StackItem } from '@patternfly/react-core'

import { SynFormField } from '../../../components/forms/SynFormField'
import type { AAPOrganization } from '../../../hooks/useAAPBrowser'

import { AAPTypeaheadSelect } from './AAPTypeaheadSelect'
import { stepHelp } from './shared/stepFieldHelp'
import { AAP_CREDENTIAL_REQUIRED_HINT } from './shared/stepFieldHelpText'

/**
 * Minimal form values for the organization field, shared by both AAP
 * step-form schemas (job and workflow job template). The field registers
 * against the surrounding form through `SynFormField`'s context.
 */
export type AAPOrganizationFormValues = {
  organization_name: string | undefined
}

/**
 * Shared organization picker for the AAP job and workflow template forms.
 * The org field is identical across both forms; only the `fieldId` prefix
 * and the downstream cascade the consumer wires through `onOrganizationChange`
 * differ.
 */
export type AAPOrganizationSelectFieldProps = Readonly<{
  /** Unique id for the field and picker input */
  fieldId: string
  /** Organizations offered by the AAP browser */
  organizations: ReadonlyArray<AAPOrganization>
  isLoading: boolean
  /** False while no AAP credential is selected — the picker is disabled and hints why */
  isActive: boolean
  /** Server-side search callback for organization names */
  onSearch: (search: string) => void
  /** Invoked after the organization field updates; clears downstream template state */
  onOrganizationChange: (organizationName: string) => void
}>

export function AAPOrganizationSelectField({
  fieldId,
  organizations,
  isLoading,
  isActive,
  onSearch,
  onOrganizationChange,
}: AAPOrganizationSelectFieldProps) {
  const options = organizations.map((org) => ({ value: org.name, label: org.name }))

  return (
    <StackItem>
      <SynFormField<AAPOrganizationFormValues, 'organization_name'>
        name="organization_name"
        label="Organization"
        labelHelp={stepHelp.aapOrganization}
        isRequired
        fieldId={fieldId}
        hint={isActive ? 'AAP organization to browse resources from' : AAP_CREDENTIAL_REQUIRED_HINT}
      >
        {({ field, fieldState, describedBy }) => (
          <AAPTypeaheadSelect
            id={fieldId}
            ariaLabel="Organization"
            options={options}
            selected={field.value ?? ''}
            onChange={(value) => {
              field.onChange(value)
              onOrganizationChange(value)
            }}
            onSearchChange={onSearch}
            placeholder="Select an organization"
            isLoading={isLoading}
            isDisabled={!isActive}
            describedBy={describedBy}
            hasError={!!fieldState.error}
          />
        )}
      </SynFormField>
    </StackItem>
  )
}
