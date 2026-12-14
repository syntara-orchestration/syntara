import { describe, expect, it } from 'vitest'

import {
  classifyResponderGroup,
  classifyResponderUser,
  hasAnyPotentialResponder,
  hasResponderTemplateExpression,
  summarizeResponderIssues,
} from './formPromptResponderStatus'

const eligibility = {
  eligibleUsernames: new Set(['allowed-user']),
  knownGroupNames: new Set(['responders']),
}

describe('form prompt responder status', () => {
  it('classifies users by submit eligibility', () => {
    expect(classifyResponderUser('allowed-user', eligibility)).toBeUndefined()
    expect(classifyResponderUser('no-access-user', eligibility)).toBe('cannot-respond')
    expect(classifyResponderUser('inactive-user', eligibility)).toBe('cannot-respond')
    expect(classifyResponderUser('deleted-user', eligibility)).toBe('cannot-respond')
  })

  it('classifies groups by directory presence', () => {
    expect(classifyResponderGroup('responders', eligibility)).toBe('membership-unverified')
    expect(classifyResponderGroup('deleted-group', eligibility)).toBe('removed')
  })

  it('summarizes existing groups as unverified rather than eligible', () => {
    expect(
      summarizeResponderIssues(['responders', 'deleted-group'], (name) => classifyResponderGroup(name, eligibility))
    ).toEqual({ removed: 1, cannotRespond: 0, membershipUnverified: 1 })
  })

  it('does not classify template expressions', () => {
    expect(hasResponderTemplateExpression(['literal-user', '${workflow_context.owner}'])).toBe(true)
    expect(classifyResponderUser('${workflow_context.owner}', eligibility)).toBeUndefined()
    expect(classifyResponderGroup('${trigger.responders}', eligibility)).toBeUndefined()
    expect(hasResponderTemplateExpression(['literal-user'])).toBe(false)
  })

  it('summarizes users who cannot respond', () => {
    expect(
      summarizeResponderIssues(['deleted-user', 'no-access-user', 'allowed-user'], (name) =>
        classifyResponderUser(name, eligibility)
      )
    ).toEqual({ removed: 0, cannotRespond: 2, membershipUnverified: 0 })
    expect(summarizeResponderIssues([], () => undefined)).toEqual({
      removed: 0,
      cannotRespond: 0,
      membershipUnverified: 0,
    })
  })

  it('leaves users unmarked when the submit list is incomplete', () => {
    const incompleteEligibility = {
      ...eligibility,
      completeness: { eligibleUsernames: false, knownGroupNames: true },
    }

    expect(classifyResponderUser('unknown-user', incompleteEligibility)).toBeUndefined()
    expect(hasAnyPotentialResponder(['unknown-user'], [], incompleteEligibility)).toBe(true)
  })

  it('counts an expression as potentially eligible for the panel alert', () => {
    expect(hasAnyPotentialResponder(['deleted-user', '${workflow_context.owner}'], [], eligibility)).toBe(true)
    expect(hasAnyPotentialResponder(['deleted-user'], ['responders'], eligibility)).toBe(true)
    expect(hasAnyPotentialResponder(['deleted-user'], ['deleted-group'], eligibility)).toBe(false)
  })
})
