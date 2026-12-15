import { ExecutorTypeEnum, type FormDefinition, type MissedSchedulePolicy, type NodeSettings } from '@syntara/contracts'

import type { ScriptAffinity } from './utils/scriptExecutionProfile'
import type { SubWorkflowOutputField } from './utils/subWorkflowOutputContract'

export type TriggerFormData = {
  name?: string
  triggerType: string
  scheduleType?: string
  cron?: string
  timezone?: string
  interval?: string
  missedSchedulePolicy?: MissedSchedulePolicy
  eventSource?: string
  eventType?: string
  webhookPath?: string
  inputSchema?: string
  /** Sub-workflow trigger: JSON text of the public output schema. */
  outputSchema?: string
  outputFields?: SubWorkflowOutputField[]
  outputMapping?: Record<string, string>
  triggerId?: string
  triggerIndex?: number
  authorizedServiceAccountIds?: string[]
  form_definition?: FormDefinition
  message?: string
  submit_label?: string
  success_message?: string
}

export type ActionFormData = {
  name: string
  executor:
    typeof ExecutorTypeEnum.SCRIPT_PYTHON | typeof ExecutorTypeEnum.SCRIPT_BASH | typeof ExecutorTypeEnum.HTTP_REQUEST
  code?: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url?: string
  headers?: Array<{ id: string; key: string; value: string }>
  body?: string
  parameters?: string
  requiresApproval?: boolean
  credential_id?: string
  /** Script Execution tab: none lets EP place; required_target pins a target. */
  affinity?: ScriptAffinity
  /** Required when affinity is required_target. */
  execution_target_id?: string
  settings?: NodeSettings
}
