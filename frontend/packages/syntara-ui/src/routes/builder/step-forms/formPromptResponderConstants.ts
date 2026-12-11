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
const RESPONDER_REMOVED_TOOLTIP = 'This responder is no longer in the directory.'
const RESPONDER_CANNOT_RESPOND_TOOLTIP = 'This responder can no longer respond to this form.'
export const RESPONDER_ALERT_TITLE = 'No eligible responders'
export const RESPONDER_STATUS_UNVERIFIED_TITLE = 'Responder status not fully verified'
export const RESPONDER_STATUS_UNVERIFIED_BODY = "We couldn't verify all configured responders."
const RESPONDER_ALERT_ALL_REMOVED = 'All configured responders were removed. Add an existing user or group.'
const RESPONDER_ALERT_CANNOT_RESPOND =
  'None of the assigned users can respond. Choose another user or add an existing group.'
const RESPONDER_ALERT_MIXED =
  'Some configured responders were removed or can no longer respond. Add at least one eligible responder.'
const RESPONDER_ALERT_UNKNOWN = "We couldn't confirm that any configured responder can respond to this form."

export function getResponderIssueSuffix(issue: ResponderIssue): string {
  return issue === 'removed' ? RESPONDER_REMOVED_SUFFIX : RESPONDER_CANNOT_RESPOND_SUFFIX
}

export function getResponderIssueTooltip(issue: ResponderIssue): string {
  return issue === 'removed' ? RESPONDER_REMOVED_TOOLTIP : RESPONDER_CANNOT_RESPOND_TOOLTIP
}

function pluralizeCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

export function getResponderUsersSummary(counts: ResponderIssueCounts): string | undefined {
  const sentences: string[] = []
  if (counts.removed > 0) {
    sentences.push(`${pluralizeCount(counts.removed, 'assigned user was', 'assigned users were')} removed.`)
  }
  if (counts.cannotRespond > 0) {
    sentences.push(
      `${pluralizeCount(counts.cannotRespond, 'assigned user can', 'assigned users can')} no longer respond to this form.`
    )
  }
  return sentences.length > 0 ? sentences.join(' ') : undefined
}

export function getResponderGroupsSummary(removed: number): string | undefined {
  if (removed === 0) return undefined
  return `${pluralizeCount(removed, 'assigned group was', 'assigned groups were')} removed.`
}

export function getResponderAlertBody(counts: ResponderIssueCounts): string {
  if (counts.removed > 0 && counts.cannotRespond > 0) return RESPONDER_ALERT_MIXED
  if (counts.cannotRespond > 0) return RESPONDER_ALERT_CANNOT_RESPOND
  if (counts.removed > 0) return RESPONDER_ALERT_ALL_REMOVED
  return RESPONDER_ALERT_UNKNOWN
}

export function getResponderRemoveAriaLabel(name: string): string {
  return `Remove responder ${name}`
}
