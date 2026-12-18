import { FormSection, StackItem } from '@patternfly/react-core'
import type { ReactElement } from 'react'

import { SynTextField } from '../../../components/forms/SynTextField'
import type { AAPWorkflowTemplateDetail } from '../../../hooks/useAAPBrowser'
import type { ExpandableCodeEditorHandle } from '../components/ExpandableCodeEditor'

import { AAPLabelsField } from './AAPLabelsField'
import { ExtraVariablesField, TagInputField } from './AAPPromptFields'
import { AAPResourceSelectField } from './AAPResourceSelectField'
import type { AAPWorkflowTemplateFormData } from './aapWorkflowTemplateSchema'
import { stepHelp } from './shared/stepFieldHelp'

type AAPWorkflowTemplatePromptFieldsProps = Readonly<{
  templateDetail: AAPWorkflowTemplateDetail | undefined
  isLoadingDetail: boolean
  inventories: Array<{ id: number; name: string }>
  loadingInventories: boolean
  labels: Array<{ id: number; name: string }>
  loadingLabels: boolean
  onSearchInventories: (search: string) => void
  onSearchLabels: (search: string) => void
  extraVarsEditorRef?: React.RefObject<ExpandableCodeEditorHandle | null>
}>

function TextInputField({
  label,
  fieldId,
  name,
  labelHelp,
}: Readonly<{
  label: string
  fieldId: string
  name: keyof AAPWorkflowTemplateFormData
  labelHelp?: ReactElement
}>) {
  return (
    <StackItem>
      <SynTextField<AAPWorkflowTemplateFormData, typeof name>
        name={name}
        label={label}
        fieldId={fieldId}
        labelHelp={labelHelp}
      />
    </StackItem>
  )
}

// eslint-disable-next-line complexity -- prompt fields branch per ask_*_on_launch flag in one form section
export function AAPWorkflowTemplatePromptFields(props: AAPWorkflowTemplatePromptFieldsProps) {
  const {
    templateDetail,
    isLoadingDetail,
    inventories,
    loadingInventories,
    labels,
    loadingLabels,
    onSearchInventories,
    onSearchLabels,
    extraVarsEditorRef,
  } = props

  if (!templateDetail && !isLoadingDetail) {
    return null
  }

  const hasAnyPromptFields =
    templateDetail?.ask_inventory_on_launch ||
    templateDetail?.ask_variables_on_launch ||
    templateDetail?.ask_limit_on_launch ||
    templateDetail?.ask_scm_branch_on_launch ||
    templateDetail?.ask_labels_on_launch ||
    templateDetail?.ask_tags_on_launch ||
    templateDetail?.ask_skip_tags_on_launch

  if (!hasAnyPromptFields) {
    return null
  }

  const inventoryDefaultName = templateDetail.default_inventory?.name

  return (
    <StackItem>
      <FormSection title="Prompt on launch" titleElement="h3">
        {templateDetail.ask_inventory_on_launch && (
          <AAPResourceSelectField<AAPWorkflowTemplateFormData>
            label="Inventory"
            fieldId="aap-wf-inventory"
            nameField="inventory_name"
            idField="inventory_id"
            items={inventories}
            isLoading={loadingInventories}
            helperText={
              inventoryDefaultName
                ? `Override default inventory for the workflow. Default: ${inventoryDefaultName}`
                : 'Override default inventory for the workflow'
            }
            placeholderText={inventoryDefaultName ? `${inventoryDefaultName} (default)` : 'No default inventory'}
            onSearchChange={onSearchInventories}
            labelHelp={stepHelp.aapInventory}
          />
        )}

        {templateDetail.ask_labels_on_launch && (
          <AAPLabelsField
            label="Labels"
            fieldId="aap-wf-labels"
            availableLabels={labels}
            isLoading={loadingLabels}
            helperText="Select or create labels for the workflow"
            placeholderText="Select or create labels"
            onSearchChange={onSearchLabels}
            labelHelp={stepHelp.aapLabels}
          />
        )}

        {templateDetail.ask_limit_on_launch && (
          <TextInputField label="Limit" fieldId="aap-wf-limit" name="limit" labelHelp={stepHelp.aapLimit} />
        )}

        {templateDetail.ask_scm_branch_on_launch && (
          <TextInputField
            label="Source control branch"
            fieldId="aap-wf-scmBranch"
            name="scm_branch"
            labelHelp={stepHelp.aapScmBranch}
          />
        )}

        {templateDetail.ask_tags_on_launch && (
          <TagInputField
            label="Job tags"
            fieldId="aap-wf-tags"
            name="tags"
            placeholder="tag1"
            helperText="Type a tag and press Enter or comma to add"
            labelHelp={stepHelp.aapWfTags}
          />
        )}

        {templateDetail.ask_skip_tags_on_launch && (
          <TagInputField
            label="Skip tags"
            fieldId="aap-wf-skipTags"
            name="skip_tags"
            placeholder="tag1"
            helperText="Type a tag and press Enter or comma to add"
            labelHelp={stepHelp.aapWfSkipTags}
          />
        )}

        {templateDetail.ask_variables_on_launch && extraVarsEditorRef && (
          <ExtraVariablesField editorRef={extraVarsEditorRef} />
        )}
      </FormSection>
    </StackItem>
  )
}
