export type ResponderIssue = 'removed' | 'cannot-respond'

export type ResponderEligibility = Readonly<{
  eligibleUsernames: ReadonlySet<string>
  knownUsernames: ReadonlySet<string>
  knownGroupNames: ReadonlySet<string>
}>

export type ResponderIssueCounts = Readonly<{
  removed: number
  cannotRespond: number
}>

const TEMPLATE_EXPRESSION_PATTERN = /\$\{[^}]+\}/

export function hasResponderTemplateExpression(names: readonly string[]): boolean {
  return names.some((name) => TEMPLATE_EXPRESSION_PATTERN.test(name))
}

export function classifyResponderUser(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name) || eligibility.eligibleUsernames.has(name)) return undefined
  return eligibility.knownUsernames.has(name) ? 'cannot-respond' : 'removed'
}

export function classifyResponderGroup(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name) || eligibility.knownGroupNames.has(name)) return undefined
  return 'removed'
}

export function summarizeResponderIssues(
  names: readonly string[],
  classify: (name: string) => ResponderIssue | undefined
): ResponderIssueCounts {
  let removed = 0
  let cannotRespond = 0
  for (const name of names) {
    const issue = classify(name)
    if (issue === 'removed') removed += 1
    if (issue === 'cannot-respond') cannotRespond += 1
  }
  return { removed, cannotRespond }
}

export function hasAnyEligibleResponder(
  users: readonly string[],
  groups: readonly string[],
  eligibility: ResponderEligibility
): boolean {
  if (hasResponderTemplateExpression(users) || hasResponderTemplateExpression(groups)) return true
  return (
    users.some((user) => eligibility.eligibleUsernames.has(user)) ||
    groups.some((group) => eligibility.knownGroupNames.has(group))
  )
}
