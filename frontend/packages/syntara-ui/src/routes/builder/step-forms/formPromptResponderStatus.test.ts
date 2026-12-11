import { describe, expect, it } from 'vitest'

import {
  classifyResponderGroup,
  classifyResponderUser,
  hasAnyEligibleResponder,
  hasResponderTemplateExpression,
  summarizeResponderIssues,
} from './formPromptResponderStatus'

const eligibility = {
  eligibleUsernames: new Set(['allowed-user']),
  knownUsernames: new Set(['allowed-user', 'inactive-user', 'no-access-user']),
  knownGroupNames: new Set(['responders']),
}

describe('form prompt responder status', () => {
  it('classifies users by permission and directory presence', () => {
    expect(classifyResponderUser('allowed-user', eligibility)).toBeUndefined()
    expect(classifyResponderUser('no-access-user', eligibility)).toBe('cannot-respond')
    expect(classifyResponderUser('inactive-user', eligibility)).toBe('cannot-respond')
    expect(classifyResponderUser('deleted-user', eligibility)).toBe('removed')
  })

  it('classifies groups by directory presence', () => {
    expect(classifyResponderGroup('responders', eligibility)).toBeUndefined()
    expect(classifyResponderGroup('deleted-group', eligibility)).toBe('removed')
  })

  it('does not classify template expressions', () => {
    expect(hasResponderTemplateExpression(['literal-user', '${workflow_context.owner}'])).toBe(true)
    expect(classifyResponderUser('${workflow_context.owner}', eligibility)).toBeUndefined()
    expect(classifyResponderGroup('${trigger.responders}', eligibility)).toBeUndefined()
    expect(hasResponderTemplateExpression(['literal-user'])).toBe(false)
  })

  it('summarizes removed and unable-to-respond values', () => {
    expect(
      summarizeResponderIssues(['deleted-user', 'no-access-user', 'allowed-user'], (name) =>
        classifyResponderUser(name, eligibility)
      )
    ).toEqual({ removed: 1, cannotRespond: 1 })
    expect(summarizeResponderIssues([], () => undefined)).toEqual({ removed: 0, cannotRespond: 0 })
  })

  it('counts an expression as potentially eligible for the panel alert', () => {
    expect(hasAnyEligibleResponder(['deleted-user', '${workflow_context.owner}'], [], eligibility)).toBe(true)
    expect(hasAnyEligibleResponder(['deleted-user'], ['responders'], eligibility)).toBe(true)
    expect(hasAnyEligibleResponder(['deleted-user'], ['deleted-group'], eligibility)).toBe(false)
  })
})
