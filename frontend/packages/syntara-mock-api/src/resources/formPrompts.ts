import { FormFieldDisplayEnum, FormFieldTypeEnum, type FormsAPI } from '@syntara/contracts'

import { executions } from './executions'
import { mockDate } from './mockDates'
import { workflows } from './workflows'
import { mockWorkflowVersionNumber } from '../utils/workflowVersion'

type FormPromptRead = FormsAPI.components['schemas']['FormPromptRead']
type FormPromptListRead = FormsAPI.components['schemas']['FormPromptListRead']
/** Mock in-memory store mutates prompts at runtime (submit, cancel, etc.). */
type MutableFormPromptRead = { -readonly [K in keyof FormPromptRead]: FormPromptRead[K] }

const MOCK_WORKFLOW_CONTEXT = {
  workflow_id: 'wf-form-prompt-demo',
  workflow_version: 1,
  workflow_name: 'Form prompt demo workflow',
} as const

type FormPromptListWorkflowContext = {
  workflow_id: string
  workflow_version: number
  workflow_name: string
}

const listWorkflowContextByExecutionId = new Map<string, FormPromptListWorkflowContext>()

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

/** Keeps pending prompt deadlines aligned with the browser clock in mock mode. */
export function alignPendingFormPromptClock(prompt: FormPromptRead): FormPromptRead {
  if (prompt.status !== 'pending') {
    return prompt
  }
  const now = Date.now()
  return {
    ...prompt,
    created_at: new Date(now - 10 * MINUTE_MS).toISOString(),
    updated_at: new Date(now - 10 * MINUTE_MS).toISOString(),
    timeout_at: new Date(now + 23 * HOUR_MS).toISOString(),
  }
}

const sampleFormDefinition: FormsAPI.components['schemas']['FormDefinition'] = {
  fields: [
    {
      value_name: 'reason',
      type: 'text',
      label: 'Reason',
      required: true,
      placeholder: 'Describe why you are approving this change',
    },
  ],
}

const textAndTextareaFormDefinition: FormsAPI.components['schemas']['FormDefinition'] = {
  fields: [
    {
      value_name: 'summary',
      type: 'text',
      label: 'Summary',
      required: true,
      placeholder: 'Describe the change',
    },
    {
      value_name: 'details',
      type: 'text',
      display: FormFieldDisplayEnum.MULTI_LINE,
      label: 'Details',
      required: false,
      placeholder: 'Additional context',
    },
  ],
}

const dynamicResolvedFormDefinition: FormsAPI.components['schemas']['FormDefinition'] = {
  fields: [
    {
      value_name: 'environment',
      type: 'dropdown',
      label: 'Environment',
      required: true,
      options: {
        source: 'dynamic_resolved',
        values: [
          { display_label: 'Development', value: 'dev' },
          { display_label: 'Production', value: 'prod' },
        ],
      },
    },
  ],
}

const orderedResponseFormDefinition: FormsAPI.components['schemas']['FormDefinition'] = {
  fields: [
    { value_name: 'deployment_name', type: FormFieldTypeEnum.TEXT, label: 'Deployment name' },
    { value_name: 'environment', type: FormFieldTypeEnum.TEXT, label: 'Environment' },
    { value_name: 'id', type: FormFieldTypeEnum.TEXT, label: 'ID' },
  ],
}

/** Records workflow metadata for API-created executions so list rows match the source workflow. */
export function registerFormPromptListWorkflowContext(
  executionId: string,
  context: FormPromptListWorkflowContext
): void {
  listWorkflowContextByExecutionId.set(executionId, context)
}

export function removeFormPromptsForExecutions(executionIds: readonly string[]): void {
  const idSet = new Set(executionIds)
  for (let i = formPrompts.length - 1; i >= 0; i--) {
    if (idSet.has(formPrompts[i].execution_id)) {
      formPrompts.splice(i, 1)
    }
  }
  for (const executionId of executionIds) {
    listWorkflowContextByExecutionId.delete(executionId)
  }
}

/** Maps a full form prompt record to the list-row shape returned by GET /form_prompts. */
export function formPromptToListRead(prompt: FormPromptRead): FormPromptListRead {
  const registered = listWorkflowContextByExecutionId.get(prompt.execution_id)
  const execution = executions.find((row) => row.id === prompt.execution_id)
  const workflow = execution?.workflow_id ? workflows.find((row) => row.id === execution.workflow_id) : undefined

  const workflow_name =
    prompt.id === 'fp-exec-form-prompt-2'
      ? 'Beta rollout workflow'
      : (workflow?.name ?? execution?.workflow_name ?? registered?.workflow_name ?? MOCK_WORKFLOW_CONTEXT.workflow_name)

  return {
    id: prompt.id!,
    created_at: prompt.created_at!,
    execution_id: prompt.execution_id,
    project_id: prompt.project_id,
    prompt_node_id: prompt.prompt_node_id,
    loop_iteration_path: prompt.loop_iteration_path ?? [],
    name: prompt.name,
    status: prompt.status!,
    timeout_at: prompt.timeout_at ?? null,
    responded_at: prompt.responded_at ?? null,
    responded_by: prompt.responded_by ?? null,
    workflow_id: workflow?.id ?? registered?.workflow_id ?? MOCK_WORKFLOW_CONTEXT.workflow_id,
    workflow_version:
      (execution as { workflow_version?: number } | undefined)?.workflow_version ??
      registered?.workflow_version ??
      mockWorkflowVersionNumber(workflow) ??
      MOCK_WORKFLOW_CONTEXT.workflow_version,
    workflow_name,
  }
}

export const formPrompts: MutableFormPromptRead[] = [
  {
    id: 'fp-exec-form-prompt-timeout-fail',
    created_at: mockDate.hoursAgo2,
    updated_at: mockDate.hoursAgo1,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt-timeout-fail',
    prompt_node_id: 'collect_input',
    name: 'Timed out operator input',
    message: 'This prompt expired without a response.',
    status: 'expired',
    timeout_at: mockDate.hoursAgo1,
    form_definition: sampleFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  {
    id: 'fp-exec-form-prompt-fallback-expired',
    created_at: mockDate.hoursAgo2,
    updated_at: mockDate.minutesAgo10,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt-fallback-continue',
    prompt_node_id: 'collect_input',
    name: 'Expired prompt before response deadline',
    message: 'The server marked this prompt expired before its response deadline.',
    status: 'expired',
    timeout_at: '2099-01-01T00:00:00.000Z',
    form_definition: sampleFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  {
    id: 'fp-exec-form-prompt-1',
    created_at: mockDate.minutesAgo10,
    updated_at: mockDate.minutesAgo10,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt',
    prompt_node_id: 'collect_input',
    name: 'Collect operator input',
    message: 'Provide details required to continue the workflow.',
    status: 'pending',
    timeout_at: mockDate.hoursFromNow23,
    form_definition: sampleFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  {
    id: 'fp-exec-form-prompt-2',
    created_at: mockDate.daysAgo2,
    updated_at: mockDate.daysAgo1,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt-submitted',
    prompt_node_id: 'confirm_details',
    name: 'Confirm deployment details',
    message: 'Review the submitted values before the workflow continues.',
    status: 'submitted',
    timeout_at: mockDate.daysAgo1,
    form_definition: sampleFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [],
    responder_groups: [],
    responders_configured: false,
    response_data: { reason: 'Approved for production rollout' },
    responded_at: mockDate.daysAgo1,
    responded_by: { id: 'user-admin', name: 'Admin User', type: 'user' },
  },
  {
    id: 'fp-exec-form-prompt-order',
    created_at: mockDate.daysAgo2,
    updated_at: mockDate.daysAgo1,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt-order',
    prompt_node_id: 'confirm_details',
    name: 'Ordered deployment response',
    message: 'Review the submitted deployment details.',
    status: 'submitted',
    timeout_at: mockDate.daysAgo1,
    form_definition: orderedResponseFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [],
    responder_groups: [],
    responders_configured: false,
    response_data: { id: '42', environment: 'stage', deployment_name: 'blue' },
    responded_at: mockDate.daysAgo1,
    responded_by: { id: 'user-admin', name: 'Admin User', type: 'user' },
  },
  {
    id: 'fp-exec-form-prompt-textarea-layout',
    created_at: mockDate.minutesAgo10,
    updated_at: mockDate.minutesAgo10,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt-textarea-layout',
    prompt_node_id: 'layout_check',
    name: 'Textarea layout check',
    message: 'Summary and details fields for respond-panel layout.',
    status: 'pending',
    timeout_at: mockDate.hoursFromNow23,
    form_definition: textAndTextareaFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  {
    id: 'fp-exec-form-prompt-dynamic',
    created_at: mockDate.minutesAgo10,
    updated_at: mockDate.minutesAgo10,
    labels: {},
    project_id: 'p-001',
    execution_id: 'exec-form-prompt',
    prompt_node_id: 'pick_environment',
    name: 'Pick environment',
    message: 'Choose where to deploy.',
    status: 'pending',
    timeout_at: mockDate.hoursFromNow23,
    form_definition: dynamicResolvedFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Deployment will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  {
    id: 'fp-alice-sandbox-1',
    created_at: mockDate.minutesAgo10,
    updated_at: mockDate.minutesAgo10,
    labels: {},
    project_id: 'p-002',
    execution_id: 'exec-form-prompt-alice',
    prompt_node_id: 'sandbox_review',
    name: 'Sandbox access review',
    message: 'Confirm sandbox access before continuing.',
    status: 'pending',
    timeout_at: mockDate.hoursFromNow23,
    form_definition: sampleFormDefinition,
    submit_label: 'Submit response',
    success_message: 'Thank you — the workflow will continue.',
    responder_users: [{ id: 'user-admin', username: 'admin' }],
    responder_groups: [],
    responders_configured: true,
    response_data: null,
    responded_at: null,
    responded_by: null,
  },
  ...Array.from({ length: 8 }, (_, index) => {
    const n = index + 1
    return {
      id: `fp-pagination-seed-${n}`,
      created_at: mockDate.minutesAgo10,
      updated_at: mockDate.minutesAgo10,
      labels: {},
      project_id: 'p-001',
      execution_id: 'exec-form-prompt-pagination',
      prompt_node_id: `pagination_prompt_${n}`,
      name: `Pagination seed prompt ${String(n).padStart(2, '0')}`,
      message: `Pagination E2E seed row ${n}.`,
      status: 'pending' as const,
      timeout_at: mockDate.hoursFromNow23,
      form_definition: sampleFormDefinition,
      submit_label: 'Submit response',
      success_message: 'Thank you — the workflow will continue.',
      responder_users: [{ id: 'user-admin', username: 'admin' }],
      responder_groups: [],
      responders_configured: true,
      response_data: null,
      responded_at: null,
      responded_by: null,
    }
  }),
]

/** When an execution is cancelled, pending prompts for that run must not accept submissions. */
export function cancelPendingFormPromptsForExecution(executionId: string): void {
  const now = mockDate.now
  for (const prompt of formPrompts) {
    if (prompt.execution_id === executionId && prompt.status === 'pending') {
      prompt.status = 'cancelled'
      prompt.updated_at = now
    }
  }
}
