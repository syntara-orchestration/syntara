import { ExecutorTypeEnum, type MissedSchedulePolicy, type NodeSettings, type WorkflowAPI } from '@syntara/contracts'

import type { ScriptAffinity } from './utils/scriptExecutionProfile'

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
  authorizedServiceAccountIds?: string[]
}

export type ActionFormData = {
  name: string
  executor:
    typeof ExecutorTypeEnum.SCRIPT_PYTHON | typeof ExecutorTypeEnum.SCRIPT_BASH | typeof ExecutorTypeEnum.HTTP_REQUEST
  code?: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'
  url?: string
  headers?: Array<{ id: string; key: string; value: string }>
  body?: string
  parameters?: string
  requiresApproval?: boolean
  credential_id?: string
  integration_id?: string
  credential_bindings?: WorkflowAPI.components['schemas']['CredentialBinding'][]
  /** Script Execution tab: none lets EP place; required_target pins a target. */
  affinity?: ScriptAffinity
  /** Required when affinity is required_target. */
  execution_target_id?: string
  settings?: NodeSettings
}
