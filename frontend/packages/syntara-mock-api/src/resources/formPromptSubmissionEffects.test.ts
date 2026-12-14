import { ActivityTypeEnum, ExecutionStatusEnum } from '@syntara/contracts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { activityExecutions } from './activityExecutions'
import { executions } from './executions'
import { applyMockFormPromptSubmissionEffects } from './formPromptSubmissionEffects'
import { formPrompts } from './formPrompts'

function requireSeed<T>(value: T | undefined, name: string): T {
  if (!value) throw new Error(`Missing mock seed: ${name}`)
  return value
}

const textareaExecution = requireSeed(
  executions.find((execution) => execution.id === 'exec-form-prompt-textarea-layout'),
  'exec-form-prompt-textarea-layout'
)
const textareaPrompt = requireSeed(
  formPrompts.find((prompt) => prompt.id === 'fp-exec-form-prompt-textarea-layout'),
  'fp-exec-form-prompt-textarea-layout'
)
const textareaActivity = requireSeed(
  activityExecutions['exec-form-prompt-textarea-layout']?.find((activity) => activity.activity_name === 'layout_check'),
  'layout_check activity'
)

const parallelExecution = requireSeed(
  executions.find((execution) => execution.id === 'exec-form-prompt'),
  'exec-form-prompt'
)
const parallelPrompt = requireSeed(
  formPrompts.find((prompt) => prompt.id === 'fp-exec-form-prompt-1'),
  'fp-exec-form-prompt-1'
)
const remainingParallelPrompt = requireSeed(
  formPrompts.find((prompt) => prompt.id === 'fp-exec-form-prompt-dynamic'),
  'fp-exec-form-prompt-dynamic'
)
const parallelActivity = requireSeed(
  activityExecutions['exec-form-prompt']?.find((activity) => activity.activity_name === 'collect_input'),
  'collect_input activity'
)

const originalState = {
  textareaExecution: structuredClone(textareaExecution),
  textareaPrompt: structuredClone(textareaPrompt),
  textareaActivity: structuredClone(textareaActivity),
  parallelExecution: structuredClone(parallelExecution),
  parallelPrompt: structuredClone(parallelPrompt),
  remainingParallelPrompt: structuredClone(remainingParallelPrompt),
  parallelActivity: structuredClone(parallelActivity),
}

function restoreState(): void {
  Object.assign(textareaExecution, structuredClone(originalState.textareaExecution))
  Object.assign(textareaPrompt, structuredClone(originalState.textareaPrompt))
  Object.assign(textareaActivity, structuredClone(originalState.textareaActivity))
  Object.assign(parallelExecution, structuredClone(originalState.parallelExecution))
  Object.assign(parallelPrompt, structuredClone(originalState.parallelPrompt))
  Object.assign(remainingParallelPrompt, structuredClone(originalState.remainingParallelPrompt))
  Object.assign(parallelActivity, structuredClone(originalState.parallelActivity))
}

describe('applyMockFormPromptSubmissionEffects', () => {
  beforeEach(() => {
    restoreState()
    Object.assign(textareaExecution, {
      status: ExecutionStatusEnum.PAUSED,
      approval_pending: false,
      input_pending: true,
      current_activities: [
        { activity_name: 'layout_check', temporal_activity_id: 'layout_check-activity', iteration: null },
      ],
    })
    Object.assign(textareaPrompt, { status: 'submitted', response_data: { summary: 'Ready', details: 'Reviewed' } })
    Object.assign(textareaActivity, {
      node_type: ActivityTypeEnum.FORM_PROMPT,
      status: 'waiting',
      completed_at: null,
      output_data: null,
    })

    Object.assign(parallelExecution, {
      status: ExecutionStatusEnum.PAUSED,
      approval_pending: false,
      input_pending: true,
      current_activities: [
        { activity_name: 'collect_input', temporal_activity_id: 'collect_input-activity', iteration: null },
      ],
    })
    Object.assign(parallelPrompt, { status: 'submitted', response_data: { reason: 'Reviewed' } })
    Object.assign(remainingParallelPrompt, { status: 'pending' })
    Object.assign(parallelActivity, {
      node_type: ActivityTypeEnum.FORM_PROMPT,
      status: 'waiting',
      completed_at: null,
      output_data: null,
    })
  })

  afterEach(restoreState)

  it('resumes a paused execution after its final form prompt is submitted', () => {
    applyMockFormPromptSubmissionEffects(textareaPrompt)

    expect(textareaExecution.input_pending).toBe(false)
    expect(textareaExecution.status).toBe(ExecutionStatusEnum.RUNNING)
    expect(textareaExecution.current_activities).toEqual([])
    expect(textareaActivity.status).toBe('completed')
    expect(textareaActivity.output_data).toEqual({ summary: 'Ready', details: 'Reviewed' })
  })

  it('keeps the execution waiting while another form prompt remains pending', () => {
    applyMockFormPromptSubmissionEffects(parallelPrompt)

    expect(parallelExecution.input_pending).toBe(true)
    expect(parallelExecution.status).toBe(ExecutionStatusEnum.PAUSED)
    expect(parallelActivity.status).toBe('completed')
  })
})
