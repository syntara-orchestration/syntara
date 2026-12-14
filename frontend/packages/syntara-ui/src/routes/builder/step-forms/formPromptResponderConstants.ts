import type { ResponderIssue, ResponderIssueCounts } from './formPromptResponderStatus'

export const FORM_PROMPT_STEP_INTRO_DESCRIPTION =
  'Pause the workflow and collect structured input from a user. Submitted values are available to downstream steps.'

export const RESPONDER_USERS_LABEL = 'Responder users'
export const RESPONDER_USERS_PLACEHOLDER = 'Select users'
export const RESPONDER_USERS_EMPTY = 'No users with permission to submit form prompts'
export const RESPONDER_USERS_LOADING = 'Loading users...'
export const RESPONDER_USERS_HELPER_TEXT =
  'Users who can respond to this prompt. Leave empty to allow any authorized user.'

export const RESPONDER_GROUPS_LABEL = 'Responder groups'
export const RESPONDER_GROUPS_PLACEHOLDER = 'Select groups'
export const RESPONDER_GROUPS_EMPTY = 'No groups available'
export const RESPONDER_GROUPS_LOADING = 'Loading groups...'
export const RESPONDER_GROUPS_HELPER_TEXT =
  'Groups whose members can respond to this prompt. Leave empty to allow any authorized user.'

const RESPONDER_REMOVED_SUFFIX = '(removed)'
const RESPONDER_CANNOT_RESPOND_SUFFIX = "(can't respond)"
const RESPONDER_GROUP_MEMBERSHIP_UNVERIFIED_SUFFIX = '(membership unverified)'
const RESPONDER_REMOVED_TOOLTIP = 'This responder is no longer in the directory.'
const RESPONDER_CANNOT_RESPOND_TOOLTIP = 'This responder can no longer respond to this form.'
const RESPONDER_GROUP_MEMBERSHIP_UNVERIFIED_TOOLTIP = 'Group membership eligibility has not been verified.'
export const RESPONDER_ALERT_TITLE = 'No eligible responders'
export const RESPONDER_STATUS_UNVERIFIED_TITLE = "Responder status couldn't be verified"
export const RESPONDER_STATUS_UNVERIFIED_BODY = 'Unconfirmed responders are left unmarked.'
const RESPONDER_ALERT_NO_ELIGIBLE = 'None of the configured responders can submit.'

export function getResponderIssueSuffix(issue: ResponderIssue): string {
  if (issue === 'removed') return RESPONDER_REMOVED_SUFFIX
  if (issue === 'cannot-respond') return RESPONDER_CANNOT_RESPOND_SUFFIX
  return RESPONDER_GROUP_MEMBERSHIP_UNVERIFIED_SUFFIX
}

export function getResponderIssueTooltip(issue: ResponderIssue): string {
  if (issue === 'removed') return RESPONDER_REMOVED_TOOLTIP
  if (issue === 'cannot-respond') return RESPONDER_CANNOT_RESPOND_TOOLTIP
  return RESPONDER_GROUP_MEMBERSHIP_UNVERIFIED_TOOLTIP
}

function pluralizeCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

export function getResponderUsersSummary(cannotRespond: number): string | undefined {
  if (cannotRespond === 0) return undefined
  return `${pluralizeCount(cannotRespond, 'assigned user can', 'assigned users can')} no longer respond to this form.`
}

export function getResponderGroupsSummary(counts: ResponderIssueCounts): string | undefined {
  const sentences: string[] = []
  if (counts.removed > 0) {
    sentences.push(`${pluralizeCount(counts.removed, 'assigned group was', 'assigned groups were')} removed.`)
  }
  if (counts.membershipUnverified > 0) {
    sentences.push(
      `Membership eligibility has not been verified for ${pluralizeCount(
        counts.membershipUnverified,
        'existing group',
        'existing groups'
      )}.`
    )
  }
  return sentences.length > 0 ? sentences.join(' ') : undefined
}

export function getResponderAlertBody(): string {
  return RESPONDER_ALERT_NO_ELIGIBLE
}

export function getResponderRemoveAriaLabel(name: string): string {
  return `Remove responder ${name}`
}
