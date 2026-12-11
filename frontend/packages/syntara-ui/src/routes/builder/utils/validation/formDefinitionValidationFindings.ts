import type { ValidationError as BuilderValidationError } from '../../builderReducer'

import { FORM_PROMPT_RESPONDER_ELIGIBILITY_RULE } from './rules/validateFormPromptResponderEligibility'

export const FORM_DEFINITION_CANVAS_VALIDATION_RULES = new Set([
  'form-prompt-form-definition',
  'form-trigger-form-definition',
  'form-trigger-dynamic-options',
  'form-trigger-type-mismatch',
])

export const FORM_SAVE_CANVAS_VALIDATION_RULES = new Set([
  ...FORM_DEFINITION_CANVAS_VALIDATION_RULES,
  FORM_PROMPT_RESPONDER_ELIGIBILITY_RULE,
])

function isFormDefinitionValidationFinding(error: Pick<BuilderValidationError, 'fieldPath' | 'rule'>): boolean {
  if (error.fieldPath?.includes('form_definition')) {
    return true
  }
  if (error.rule && FORM_DEFINITION_CANVAS_VALIDATION_RULES.has(error.rule)) {
    return true
  }
  return false
}

export function isFormDefinitionValidationFindingForNode(error: BuilderValidationError, nodeId: string): boolean {
  return error.nodeId === nodeId && isFormDefinitionValidationFinding(error)
}
