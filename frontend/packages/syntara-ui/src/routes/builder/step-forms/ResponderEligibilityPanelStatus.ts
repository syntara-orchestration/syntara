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
import type { ResponderLookupStatus } from './useResponderEligibility'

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

type GetResponderPanelStatusOptions = Readonly<{
  userLookupStatus: ResponderLookupStatus
  groupLookupStatus: ResponderLookupStatus
  eligibility: ResponderEligibility
  users: readonly string[]
  groups: readonly string[]
}>

export function getResponderPanelStatus({
  userLookupStatus,
  groupLookupStatus,
  eligibility,
  users,
  groups,
}: GetResponderPanelStatusOptions): ResponderPanelStatus {
  const hasLiteralUsers = users.some((name) => name.length > 0 && !hasResponderTemplateExpression([name]))
  const hasLiteralGroups = groups.some((name) => name.length > 0 && !hasResponderTemplateExpression([name]))
  const hasConfiguredResponders = users.length + groups.length > 0
  const hasLiteralConfiguredResponders = hasLiteralUsers || hasLiteralGroups

  const getUserValueIssue = (name: string) => classifyResponderUser(name, eligibility)
  const getGroupValueIssue = (name: string) => classifyResponderGroup(name, eligibility)
  const userIssueCounts = summarizeResponderIssues(users, getUserValueIssue)
  const groupIssueCounts = summarizeResponderIssues(groups, getGroupValueIssue)
  const unverifiedGroupCount = groups.filter(
    (group) => !hasResponderTemplateExpression([group]) && eligibility.knownGroupNames.has(group)
  ).length
  const hasUnverifiedSource =
    (hasLiteralUsers && (userLookupStatus === 'incomplete' || userLookupStatus === 'unavailable')) ||
    (hasLiteralGroups && (groupLookupStatus === 'incomplete' || groupLookupStatus === 'unavailable'))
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
      hasLiteralConfiguredResponders && hasUnverifiedSource ? RESPONDER_STATUS_UNVERIFIED_BODY : undefined,
  }
}
