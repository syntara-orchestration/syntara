import { ActivityTypeEnum, RegistryStepId as ContractRegistryStepId, TriggerTypeEnum } from '@syntara/contracts'

/**
 * Palette ids. Shared steps use the backend kinds from the contracts registry
 * (so permission gating and the execution plane match the step type). Form and
 * human-task entries that are still palette-only are added here.
 */
export const RegistryStepId = {
  ...ContractRegistryStepId,
  TRIGGER_FORM: TriggerTypeEnum.FORM_TRIGGER,
  FORM_PROMPT: ActivityTypeEnum.FORM_PROMPT,
  HUMAN_TASKS: 'human-tasks',
} as const

export type RegistryStepIdUnion = (typeof RegistryStepId)[keyof typeof RegistryStepId]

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
