import type { ValueOf } from './types'

/**
 * Step type and subtype identifiers for the builder StepRegistry (Add step panel).
 * Use these constants instead of string literals when comparing or registering registry ids.
 *
 * @example
 * import { RegistryStepId } from '@/constants/registryStepIds'
 *
 * if (stepTypeId === RegistryStepId.TRIGGER) { ... }
 * StepRegistry.register({ id: RegistryStepId.ACTION, ... })
 */
export const RegistryStepId = {
  TRIGGER: 'trigger',
  TRIGGER_MANUAL: 'trigger-manual',
  TRIGGER_FORM: 'trigger-form',
  TRIGGER_SCHEDULED: 'trigger-scheduled',
  TRIGGER_WEBHOOK: 'trigger-webhook',
  TRIGGER_EDA: 'trigger-eda',
  TRIGGER_SUBWORKFLOW: 'trigger-subworkflow',
  ACTION: 'action',
  ACTION_SCRIPT_PYTHON: 'action-script-python',
  ACTION_SCRIPT_BASH: 'action-script-bash',
  ACTION_API: 'action-api',
  APPROVAL: 'approval',
  FORM_PROMPT: 'form-prompt',
  HUMAN_TASKS: 'human-tasks',
  LOGIC: 'logic',
  LOGIC_CONDITION: 'logic-condition',
  LOGIC_CONVERGE: 'logic-converge',
  LOGIC_LOOP: 'logic-loop',
  LOGIC_SWITCH: 'logic-switch',
  LOGIC_WAIT: 'logic-wait',
  AGENT: 'agent',
  AAP_EXECUTION: 'aap-execution',
  AAP_JOB_TEMPLATE: 'aap-job-template',
  AAP_WORKFLOW_TEMPLATE: 'aap-workflow-template',
  SUB_WORKFLOW: 'sub-workflow',
  GENERIC: 'generic',
} as const

/** Union of registry step id values */
export type RegistryStepIdUnion = ValueOf<typeof RegistryStepId>

/**
 * Set of all AAP (Ansible Automation Platform) step type IDs.
 * Use this to check if a step is any AAP variant instead of manually checking each type.
 *
 * @example
 * if (AAP_STEP_IDS.has(stepId as RegistryStepIdUnion)) {
 *   // Handle AAP step (custom icon, colors, etc.)
 * }
 */
export const AAP_STEP_IDS = new Set<RegistryStepIdUnion>([
  RegistryStepId.AAP_EXECUTION,
  RegistryStepId.AAP_JOB_TEMPLATE,
  RegistryStepId.AAP_WORKFLOW_TEMPLATE,
])
