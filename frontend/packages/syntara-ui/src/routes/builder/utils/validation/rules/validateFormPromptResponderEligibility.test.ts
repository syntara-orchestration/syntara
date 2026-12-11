import { ActivityTypeEnum, type Activity } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import type { ResponderEligibility } from '../../../step-forms/formPromptResponderStatus'

import { validateFormPromptResponderEligibility } from './validateFormPromptResponderEligibility'

const eligibility: ResponderEligibility = {
  eligibleUsernames: new Set(['allowed-user']),
  knownUsernames: new Set(['allowed-user', 'no-access-user']),
  knownGroupNames: new Set(['responders']),
}

function formPrompt(parameters: Record<string, unknown>, name = 'Intake'): Activity {
  return {
    id: 'form-1',
    name,
    type: ActivityTypeEnum.FORM_PROMPT,
    parameters,
  }
}

describe('validateFormPromptResponderEligibility', () => {
  it('does not block when eligibility is unavailable', () => {
    expect(
      validateFormPromptResponderEligibility([formPrompt({ responder_users: ['missing-user'] })], [], undefined)
    ).toEqual([])
  })

  it('reports one error when every literal responder is unavailable', () => {
    const errors = validateFormPromptResponderEligibility(
      [formPrompt({ responder_users: ['missing-user'], responder_groups: ['missing-group'] })],
      [],
      { responderEligibility: eligibility }
    )

    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      severity: 'error',
      rule: 'form-prompt-responder-eligibility',
      nodeId: 'form-1',
      fieldPath: 'parameters.responder_users',
      message:
        'Form "Intake": None of the assigned responders can respond. Choose a user who can respond or an existing group.',
    })
  })

  it('allows an eligible user', () => {
    expect(
      validateFormPromptResponderEligibility([formPrompt({ responder_users: ['allowed-user'] })], [], {
        responderEligibility: eligibility,
      })
    ).toEqual([])
  })

  it('allows an existing group', () => {
    expect(
      validateFormPromptResponderEligibility(
        [formPrompt({ responder_users: ['missing-user'], responder_groups: ['responders'] })],
        [],
        { responderEligibility: eligibility }
      )
    ).toEqual([])
  })

  it('skips responder lists that contain a template expression', () => {
    expect(
      validateFormPromptResponderEligibility(
        [formPrompt({ responder_users: ['${workflow_context.owner}', 'missing-user'] })],
        [],
        { responderEligibility: eligibility }
      )
    ).toEqual([])
  })

  it('does not report an empty responder list', () => {
    expect(
      validateFormPromptResponderEligibility([formPrompt({ responder_users: [], responder_groups: [] })], [], {
        responderEligibility: eligibility,
      })
    ).toEqual([])
  })
})
