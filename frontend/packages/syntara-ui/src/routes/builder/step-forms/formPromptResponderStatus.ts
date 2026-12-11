import { ActivityTypeEnum, type Activity } from '@syntara/contracts'

export type ResponderIssue = 'removed' | 'cannot-respond'

export type ResponderEligibility = Readonly<{
  eligibleUsernames: ReadonlySet<string>
  knownUsernames: ReadonlySet<string>
  knownGroupNames: ReadonlySet<string>
  /** A false flag means the corresponding source stopped at a pagination safety cap. */
  completeness?: Readonly<{
    eligibleUsernames: boolean
    knownUsernames: boolean
    knownGroupNames: boolean
  }>
}>

export type ResponderIssueCounts = Readonly<{
  removed: number
  cannotRespond: number
}>

const TEMPLATE_EXPRESSION_PATTERN = /\$\{[^}]+\}/

export function hasResponderTemplateExpression(names: readonly string[]): boolean {
  return names.some((name) => TEMPLATE_EXPRESSION_PATTERN.test(name))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** Whether a workflow needs directory data to evaluate any literal Form Prompt responders. */
export function hasLiteralFormPromptResponders(activities: readonly Activity[]): boolean {
  return activities.some((activity) => {
    if (activity.type !== ActivityTypeEnum.FORM_PROMPT || !isRecord(activity.parameters)) return false

    const users = readStringArray(activity.parameters.responder_users)
    const groups = readStringArray(activity.parameters.responder_groups)
    return [...users, ...groups].some((name) => name.length > 0 && !TEMPLATE_EXPRESSION_PATTERN.test(name))
  })
}

export function classifyResponderUser(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name) || eligibility.eligibleUsernames.has(name)) return undefined
  if (eligibility.completeness?.knownUsernames !== false && !eligibility.knownUsernames.has(name)) return 'removed'
  if (eligibility.completeness?.eligibleUsernames !== false && eligibility.knownUsernames.has(name)) {
    return 'cannot-respond'
  }
  return undefined
}

export function classifyResponderGroup(name: string, eligibility: ResponderEligibility): ResponderIssue | undefined {
  if (TEMPLATE_EXPRESSION_PATTERN.test(name) || eligibility.knownGroupNames.has(name)) return undefined
  return eligibility.completeness?.knownGroupNames === false ? undefined : 'removed'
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
  const hasEligibleOrPossiblyEligibleUser = users.some(
    (user) =>
      eligibility.eligibleUsernames.has(user) ||
      (eligibility.completeness?.eligibleUsernames === false &&
        (eligibility.knownUsernames.has(user) || eligibility.completeness.knownUsernames === false))
  )
  const hasEligibleOrPossiblyEligibleGroup = groups.some(
    (group) => eligibility.knownGroupNames.has(group) || eligibility.completeness?.knownGroupNames === false
  )

  return hasEligibleOrPossiblyEligibleUser || hasEligibleOrPossiblyEligibleGroup
}
