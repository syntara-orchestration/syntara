export type ResponderIssue = 'removed' | 'cannot-respond' | 'membership-unverified'

export type ResponderEligibility = Readonly<{
  eligibleUsernames: ReadonlySet<string>
  knownGroupNames: ReadonlySet<string>
  /** A false flag means the corresponding source stopped at a pagination safety cap. */
  completeness?: Readonly<{
    eligibleUsernames: boolean
    knownGroupNames: boolean
  }>
}>

export type ResponderIssueCounts = Readonly<{
  removed: number
  cannotRespond: number
  membershipUnverified: number
}>

const TEMPLATE_EXPRESSION_PATTERN = /\$\{[^}]+\}/

export function hasResponderTemplateExpression(names: readonly string[]): boolean {
  return names.some((name) => TEMPLATE_EXPRESSION_PATTERN.test(name))
}

export function classifyResponderUser(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name) || eligibility.eligibleUsernames.has(name)) return undefined
  return eligibility.completeness?.eligibleUsernames === false ? undefined : 'cannot-respond'
}

export function classifyResponderGroup(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name)) return undefined
  if (eligibility.knownGroupNames.has(name)) return 'membership-unverified'
  return eligibility.completeness?.knownGroupNames === false ? undefined : 'removed'
}

export function summarizeResponderIssues(
  names: readonly string[],
  classify: (name: string) => ResponderIssue | undefined
): ResponderIssueCounts {
  let removed = 0
  let cannotRespond = 0
  let membershipUnverified = 0
  for (const name of names) {
    const issue = classify(name)
    if (issue === 'removed') removed += 1
    if (issue === 'cannot-respond') cannotRespond += 1
    if (issue === 'membership-unverified') membershipUnverified += 1
  }
  return { removed, cannotRespond, membershipUnverified }
}

/** Existing groups are potential responders because member-level submit permission is not checked here. */
export function hasAnyPotentialResponder(
  users: readonly string[],
  groups: readonly string[],
  eligibility: ResponderEligibility
): boolean {
  if (hasResponderTemplateExpression(users) || hasResponderTemplateExpression(groups)) return true
  const hasEligibleOrPossiblyEligibleUser = users.some(
    (user) => eligibility.eligibleUsernames.has(user) || eligibility.completeness?.eligibleUsernames === false
  )
  const hasPotentiallyEligibleGroup = groups.some(
    (group) => eligibility.knownGroupNames.has(group) || eligibility.completeness?.knownGroupNames === false
  )

  return hasEligibleOrPossiblyEligibleUser || hasPotentiallyEligibleGroup
}
