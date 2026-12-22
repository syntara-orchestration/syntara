import { parseFormDefinitionErrorLocation } from '../../../../forms/formDefinitionValidationMessage'
import { useWorkflowStore } from '../../../../stores/useWorkflowStore'
import type { ValidationError as BuilderValidationError, ValidationSeverity } from '../../builderReducer'

import { FORM_DEFINITION_CANVAS_VALIDATION_RULES } from './formDefinitionValidationFindings'
import type { ValidationError as UtilsValidationError } from './types'

type LookupNodeNameOptions = Readonly<{
  activityIdFallback?: boolean
}>

/** Canvas rules that overlap backend workflow validate for form definitions. */
const FORM_DEFINITION_FRONTEND_RULES = FORM_DEFINITION_CANVAS_VALIDATION_RULES

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Look up the authored field label for a backend validation path, when available. */
export function lookupFormFieldLabel(nodeId: string | null, fieldPath: string | null | undefined): string | undefined {
  if (!nodeId) return undefined
  const location = parseFormDefinitionErrorLocation(fieldPath)
  if (!location) return undefined

  const currentWorkflow = useWorkflowStore.getState().currentWorkflow
  const activity = currentWorkflow?.workflow?.activities?.find((item) => item.id === nodeId)
  const trigger = currentWorkflow?.triggers?.find((item) => item.id === nodeId)
  const parameters = activity?.parameters ?? trigger?.parameters
  if (!isRecord(parameters)) return undefined

  const formDefinition = parameters.form_definition
  if (!isRecord(formDefinition) || !Array.isArray(formDefinition.fields)) return undefined
  const field: unknown = formDefinition.fields[location.fieldIndex]
  if (!isRecord(field)) return undefined

  if (typeof field.label === 'string' && field.label.trim()) return field.label.trim()
  if (typeof field.value_name === 'string' && field.value_name.trim()) return field.value_name.trim()
  return undefined
}

/**
 * Backend validate returns the same form-definition issues with field paths.
 * Drop overlapping frontend canvas errors so verify/publish banners are not duplicated.
 */
export function filterFrontendFormDefinitionErrorsCoveredByBackend(
  frontendErrors: UtilsValidationError[],
  backendBannerErrors: ReadonlyArray<BuilderValidationError>
): UtilsValidationError[] {
  const nodesWithBackendFormFindings = new Set(
    backendBannerErrors
      .filter((error) => error.fieldPath?.includes('form_definition') && error.nodeId)
      .map((error) => error.nodeId as string)
  )

  if (nodesWithBackendFormFindings.size === 0) {
    return frontendErrors
  }

  return frontendErrors.filter((error) => {
    if (!error.nodeId || !FORM_DEFINITION_FRONTEND_RULES.has(error.rule)) {
      return true
    }
    return !nodesWithBackendFormFindings.has(error.nodeId)
  })
}

export function lookupValidationNodeName(
  nodeId: string | null | undefined,
  options?: LookupNodeNameOptions
): string | undefined {
  if (!nodeId) return undefined
  const currentWorkflow = useWorkflowStore.getState().currentWorkflow
  const activity = currentWorkflow?.workflow?.activities?.find((item) => item.id === nodeId)
  if (activity) {
    return activity.name ?? (options?.activityIdFallback ? nodeId : undefined)
  }
  const trigger = currentWorkflow?.triggers?.find((item) => item.id === nodeId)
  if (trigger) {
    return trigger.name ?? nodeId
  }
  return undefined
}

/** Step-type labels, matching the step palette, for steps with no author-given name. */
const STEP_TYPE_LABELS: Readonly<Record<string, string>> = {
  script_python: 'Python Script',
  script_bash: 'Bash Script',
  sub_workflow: 'Sub-workflow',
  condition: 'Conditional',
  converge: 'Converge',
  loop: 'Loop',
}

/**
 * A readable label for a finding's step when it has no author-given name, derived from the step
 * type (so the banner reads "Sub-workflow" instead of a raw activity id). Returns undefined when
 * the node is not a known-typed activity, so callers can fall back to the id.
 */
export function lookupValidationNodeTypeLabel(nodeId: string | null | undefined): string | undefined {
  if (!nodeId) return undefined
  const currentWorkflow = useWorkflowStore.getState().currentWorkflow
  const activity = currentWorkflow?.workflow?.activities?.find((item) => item.id === nodeId)
  return activity ? STEP_TYPE_LABELS[activity.type] : undefined
}

function utilsSeverityToBannerSeverity(severity: UtilsValidationError['severity'] | undefined): ValidationSeverity {
  return severity === 'warning' ? 'warning' : 'error'
}

/** Maps canvas `validateWorkflow` / `validateMinimumWorkflow` errors to builder banner shape. */
export function mapUtilsValidationErrorsToBanner(
  errors: UtilsValidationError[],
  options?: LookupNodeNameOptions
): BuilderValidationError[] {
  return errors.map((error) => ({
    message: error.message,
    nodeId: error.nodeId ?? null,
    nodeName: lookupValidationNodeName(error.nodeId, options),
    severity: utilsSeverityToBannerSeverity(error.severity),
    rule: error.rule,
    fieldPath: error.fieldPath ?? null,
  }))
}

/** Publish/run gating uses error severity only; warnings stay visible on the banner. */
export function countBlockingValidationErrors(errors: ReadonlyArray<BuilderValidationError>): number {
  return errors.filter((error) => error.severity !== 'warning').length
}
