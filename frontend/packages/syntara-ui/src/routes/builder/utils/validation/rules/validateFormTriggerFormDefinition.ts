import { TriggerTypeEnum, type Activity } from '@syntara/contracts'

import { prepareFormDefinitionForCommit } from '../../../../../forms/dateFieldUtils'
import { safeParseFormDefinition } from '../../../../../forms/formDefinitionSchema'
import { humanizeFormDefinitionValidationError } from '../../../../../forms/humanizeFormDefinitionValidationError'
import type { EdgeConnection } from '../../../types/edge'
import type { ValidationContext, ValidationError } from '../types'

const FORM_TRIGGER_PARAMETER_KEYS = ['form_definition', 'message', 'submit_label', 'success_message'] as const

type DraftFormField = { type?: string; value_name?: string; options?: { source?: string } }

function hasFormTriggerParameterKeys(parameters: Record<string, unknown> | undefined): boolean {
  if (!parameters) return false
  return FORM_TRIGGER_PARAMETER_KEYS.some((key) => key in parameters)
}

function formTriggerDynamicOptionErrors(
  triggerId: string,
  nodeName: string,
  fields: ReadonlyArray<DraftFormField>
): ValidationError[] {
  const errors: ValidationError[] = []
  for (const field of fields) {
    if (field.type !== 'dropdown' && field.type !== 'multi_select') continue
    if (field.options?.source !== 'dynamic') continue
    const fieldName = field.value_name ?? 'field'
    errors.push({
      id: `form-trigger-dynamic-options-${triggerId}-${fieldName}`,
      severity: 'error',
      rule: 'form-trigger-dynamic-options',
      message: `Form trigger "${nodeName}": field "${fieldName}" uses dynamic options, which are not supported on a form trigger`,
      nodeId: triggerId,
    })
  }
  return errors
}

function readDraftFormFields(raw: unknown): DraftFormField[] | undefined {
  const fields = (raw as { fields?: DraftFormField[] } | undefined)?.fields
  return Array.isArray(fields) && fields.length > 0 ? fields : undefined
}

type InvalidFormDefinitionErrorsInput = Readonly<{
  nodeName: string
  nodeId: string
  rule: string
  formDefinitionForLabels: unknown
  parsed: Extract<ReturnType<typeof safeParseFormDefinition>, { success: false }>
}>

function invalidFormDefinitionErrors(input: InvalidFormDefinitionErrorsInput): ValidationError[] {
  return input.parsed.errors.map((error, index) => ({
    id: `${input.rule}-${input.nodeId}-${index}`,
    severity: 'error' as const,
    rule: input.rule,
    message: `Form trigger "${input.nodeName}": ${humanizeFormDefinitionValidationError(error, { formDefinition: input.formDefinitionForLabels })}`,
    nodeId: input.nodeId,
    fieldPath: `parameters.form_definition.${error.field}`,
  }))
}

function formTriggerDefinitionErrors(trigger: Activity): ValidationError[] {
  const nodeName = trigger.name ?? trigger.id
  const raw = (trigger.parameters as { form_definition?: unknown } | undefined)?.form_definition
  const parsed = safeParseFormDefinition(
    prepareFormDefinitionForCommit((raw ?? { fields: [] }) as Parameters<typeof prepareFormDefinitionForCommit>[0])
  )

  if (parsed.success && parsed.data.fields.length === 0) {
    return [
      {
        id: `form-trigger-definition-${trigger.id}`,
        severity: 'error',
        rule: 'form-trigger-form-definition',
        message: `Form trigger "${nodeName}" has an invalid form definition: Add at least one form field`,
        nodeId: trigger.id,
      },
    ]
  }

  if (parsed.success) {
    return []
  }

  const draftFields = readDraftFormFields(raw)
  const dynamicErrors = draftFields ? formTriggerDynamicOptionErrors(trigger.id, nodeName, draftFields) : []

  return [
    ...dynamicErrors,
    ...invalidFormDefinitionErrors({
      nodeName,
      nodeId: trigger.id,
      rule: 'form-trigger-form-definition',
      formDefinitionForLabels: raw ?? { fields: [] },
      parsed,
    }),
  ]
}

function validateSingleFormTrigger(trigger: Activity): ValidationError[] {
  const nodeName = trigger.name ?? trigger.id
  const parameters = trigger.parameters as Record<string, unknown> | undefined

  if (trigger.type === TriggerTypeEnum.MANUAL_TRIGGER && hasFormTriggerParameterKeys(parameters)) {
    return [
      {
        id: `form-trigger-type-mismatch-${trigger.id}`,
        severity: 'error',
        rule: 'form-trigger-type-mismatch',
        message:
          `Trigger "${nodeName}" uses form trigger settings but its type is manual_trigger. ` +
          'Remove the trigger and add a Form trigger from the palette, or clear the form fields and use a manual trigger.',
        nodeId: trigger.id,
      },
    ]
  }

  if (trigger.type !== TriggerTypeEnum.FORM_TRIGGER) {
    return []
  }

  const raw = (trigger.parameters as { form_definition?: unknown } | undefined)?.form_definition
  const parsed = safeParseFormDefinition(
    prepareFormDefinitionForCommit((raw ?? { fields: [] }) as Parameters<typeof prepareFormDefinitionForCommit>[0])
  )
  if (parsed.success && parsed.data.fields.length > 0) {
    return formTriggerDynamicOptionErrors(trigger.id, nodeName, parsed.data.fields)
  }

  return formTriggerDefinitionErrors(trigger)
}

export function validateFormTriggerFormDefinition(
  activities: Activity[],
  edges: EdgeConnection[],
  context?: ValidationContext
): ValidationError[] {
  if (activities.length === 0 && edges.length === 0 && context === undefined) {
    return []
  }

  const triggers = context?.triggers ?? []
  return triggers.flatMap((trigger) => validateSingleFormTrigger(trigger))
}
