import type { FormsAPI } from '@syntara/contracts'

type FormPromptRead = FormsAPI.components['schemas']['FormPromptRead']

export function isFormPromptPastResponseTimeout(timeoutAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!timeoutAt) return false
  const timeoutMs = Date.parse(timeoutAt)
  return !Number.isNaN(timeoutMs) && nowMs >= timeoutMs
}

/** Whether the user can still fill out and submit the response form.
 * Server status is authoritative: only `pending` prompts remain open.
 * The local deadline check applies only while the server still says `pending`.
 */
export function isFormPromptResponsePending(prompt: FormPromptRead, nowMs = Date.now()): boolean {
  if (prompt.status !== 'pending') return false
  return !isFormPromptPastResponseTimeout(prompt.timeout_at, nowMs)
}

export function formPromptClosedStatusLabel(prompt: FormPromptRead, nowMs = Date.now()): string {
  if (isFormPromptPastResponseTimeout(prompt.timeout_at, nowMs) || prompt.status === 'expired') {
    return 'expired'
  }
  return prompt.status ?? 'closed'
}
