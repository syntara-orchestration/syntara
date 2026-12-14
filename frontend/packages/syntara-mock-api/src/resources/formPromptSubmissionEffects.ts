import { ActivityTypeEnum, ExecutionStatusEnum, type FormsAPI } from '@syntara/contracts'

import { activityExecutions } from './activityExecutions'
import { approvals } from './approvals'
import { executions } from './executions'
import { formPrompts } from './formPrompts'
import { mockDate } from './mockDates'

type SubmittedFormPrompt = Pick<
  FormsAPI.components['schemas']['FormPromptRead'],
  'execution_id' | 'prompt_node_id' | 'response_data'
>

/** Simulates the waiting activity resuming after a form prompt is submitted. */
export function applyMockFormPromptSubmissionEffects(prompt: SubmittedFormPrompt): void {
  const execution = executions.find((candidate) => candidate.id === prompt.execution_id)
  if (!execution) return

  const now = mockDate.now
  const activities = activityExecutions[prompt.execution_id] ?? []
  const submittedActivity = activities.find(
    (activity) => activity.activity_name === prompt.prompt_node_id && activity.status === 'waiting'
  )

  if (submittedActivity) {
    Object.assign(submittedActivity, {
      status: 'completed',
      completed_at: now,
      updated_at: now,
      output_data: prompt.response_data ?? {},
    })
  }

  const hasPendingFormPrompt = formPrompts.some(
    (candidate) => candidate.execution_id === prompt.execution_id && candidate.status === 'pending'
  )
  const hasPendingApproval =
    execution.approval_pending === true ||
    approvals.some((approval) => approval.execution_id === prompt.execution_id && approval.status === 'pending')
  const hasWaitingHumanInputActivity = activities.some(
    (activity) =>
      activity.status === 'waiting' &&
      (activity.node_type === ActivityTypeEnum.APPROVAL || activity.node_type === ActivityTypeEnum.FORM_PROMPT)
  )
  const inputPending = hasPendingFormPrompt || hasPendingApproval || hasWaitingHumanInputActivity

  const mutableExecution = execution as {
    input_pending?: boolean
    current_activities?: Array<unknown>
  }
  mutableExecution.input_pending = inputPending
  execution.updated_at = now

  if (!inputPending) {
    if (execution.status === ExecutionStatusEnum.PAUSED) {
      execution.status = ExecutionStatusEnum.RUNNING
    }
    mutableExecution.current_activities = []
  }
}
