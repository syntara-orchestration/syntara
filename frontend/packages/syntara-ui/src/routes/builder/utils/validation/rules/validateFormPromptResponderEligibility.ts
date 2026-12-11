import { ActivityTypeEnum, type Activity } from '@syntara/contracts'

import { hasAnyEligibleResponder, hasResponderTemplateExpression } from '../../../step-forms/formPromptResponderStatus'
import type { EdgeConnection } from '../../../types/edge'
import type { ValidationContext, ValidationError } from '../types'

export const FORM_PROMPT_RESPONDER_ELIGIBILITY_RULE = 'form-prompt-responder-eligibility'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

export function validateFormPromptResponderEligibility(
  activities: Activity[],
  _edges: EdgeConnection[],
  context?: ValidationContext
): ValidationError[] {
  const eligibility = context?.responderEligibility
  if (!eligibility) return []

  const errors: ValidationError[] = []
  for (const activity of activities) {
    if (activity.type !== ActivityTypeEnum.FORM_PROMPT) continue
    if (!isRecord(activity.parameters)) continue

    const users = readStringArray(activity.parameters.responder_users)
    const groups = readStringArray(activity.parameters.responder_groups)
    if (users.length + groups.length === 0) continue
    if (hasResponderTemplateExpression(users) || hasResponderTemplateExpression(groups)) continue
    if (hasAnyEligibleResponder(users, groups, eligibility)) continue

    const formName = activity.name ?? activity.id
    errors.push({
      id: `${FORM_PROMPT_RESPONDER_ELIGIBILITY_RULE}-${activity.id}`,
      severity: 'error',
      rule: FORM_PROMPT_RESPONDER_ELIGIBILITY_RULE,
      message: `Form "${formName}": None of the assigned responders can respond. Choose a user who can respond or an existing group.`,
      nodeId: activity.id,
      fieldPath: users.length > 0 ? 'parameters.responder_users' : 'parameters.responder_groups',
    })
  }

  return errors
}
