import {
  RESPONDER_STATUS_UNVERIFIED_BODY,
  getResponderAlertBody,
  getResponderGroupsSummary,
  getResponderUsersSummary,
} from './formPromptResponderConstants'
import {
  classifyResponderGroup,
  classifyResponderUser,
  hasAnyPotentialResponder,
  hasResponderTemplateExpression,
  summarizeResponderIssues,
  type ResponderEligibility,
  type ResponderIssue,
  type ResponderIssueCounts,
} from './formPromptResponderStatus'
import type { ResponderEligibilityStatus } from './useResponderEligibility'

const EMPTY_RESPONDER_ISSUES: ResponderIssueCounts = { removed: 0, cannotRespond: 0 }

export type ResponderPanelStatus = Readonly<{
  userIssueCounts: ResponderIssueCounts
  groupIssueCounts: ResponderIssueCounts
  getUserValueIssue?: (name: string) => ResponderIssue | undefined
  getGroupValueIssue?: (name: string) => ResponderIssue | undefined
  userStatusHelperText?: string
  groupStatusHelperText?: string
  alertBody?: string
  verificationNote?: string
}>

export function getResponderPanelStatus(
  status: ResponderEligibilityStatus,
  eligibility: ResponderEligibility | undefined,
  users: readonly string[],
  groups: readonly string[]
): ResponderPanelStatus {
  const hasLiteralUsers = users.some((name) => name.length > 0 && !hasResponderTemplateExpression([name]))
  const hasLiteralGroups = groups.some((name) => name.length > 0 && !hasResponderTemplateExpression([name]))
  const hasConfiguredResponders = users.length + groups.length > 0
  const hasLiteralConfiguredResponders = hasLiteralUsers || hasLiteralGroups
  if (status !== 'ready' || !eligibility) {
    return {
      userIssueCounts: EMPTY_RESPONDER_ISSUES,
      groupIssueCounts: EMPTY_RESPONDER_ISSUES,
      verificationNote:
        hasLiteralConfiguredResponders && status === 'unavailable' ? RESPONDER_STATUS_UNVERIFIED_BODY : undefined,
    }
  }

  const getUserValueIssue = (name: string) => classifyResponderUser(name, eligibility)
  const getGroupValueIssue = (name: string) => classifyResponderGroup(name, eligibility)
  const userIssueCounts = summarizeResponderIssues(users, getUserValueIssue)
  const groupIssueCounts = summarizeResponderIssues(groups, getGroupValueIssue)
  const unverifiedGroupCount = groups.filter(
    (group) => !hasResponderTemplateExpression([group]) && eligibility.knownGroupNames.has(group)
  ).length
  const hasIncompleteSource =
    (hasLiteralUsers && eligibility.completeness?.eligibleUsernames === false) ||
    (hasLiteralGroups && eligibility.completeness?.knownGroupNames === false)
  const alertBody =
    hasConfiguredResponders && !hasAnyPotentialResponder(users, groups, eligibility)
      ? getResponderAlertBody()
      : undefined

  return {
    userIssueCounts,
    groupIssueCounts,
    getUserValueIssue,
    getGroupValueIssue,
    userStatusHelperText: getResponderUsersSummary(userIssueCounts.cannotRespond),
    groupStatusHelperText: getResponderGroupsSummary(groupIssueCounts.removed, unverifiedGroupCount),
    alertBody,
    verificationNote:
      hasLiteralConfiguredResponders && hasIncompleteSource ? RESPONDER_STATUS_UNVERIFIED_BODY : undefined,
  }
}
