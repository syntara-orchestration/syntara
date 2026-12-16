import { RegistryStepId } from '../../constants/registryStepIds'

/** Get formId for add mode based on step type and subtype */
export function getAddModeFormId(
  stepTypeId: string | null | undefined,
  stepSubtypeId: string | null | undefined
): string | undefined {
  // Action step subtypes
  if (stepTypeId === RegistryStepId.ACTION && stepSubtypeId) {
    const actionFormMap: Record<string, string> = {
      [RegistryStepId.ACTION_SCRIPT_PYTHON]: 'action-step-form',
      [RegistryStepId.ACTION_SCRIPT_BASH]: 'action-step-form',
      [RegistryStepId.ACTION_API]: 'action-step-form',
      [RegistryStepId.SUB_WORKFLOW]: 'sub-workflow-node-form',
    }
    return actionFormMap[stepSubtypeId]
  }

  // Simple step types without subtypes
  const simpleFormMap: Record<string, string> = {
    [RegistryStepId.TRIGGER]: 'trigger-step-form',
    [RegistryStepId.ACTION]: 'action-step-form',
    [RegistryStepId.AGENT]: 'ai-agent-step-form',
    [RegistryStepId.APPROVAL]: 'approval-step-form',
  }
  if (stepTypeId && stepTypeId in simpleFormMap) return simpleFormMap[stepTypeId]

  // Human task subtypes
  if (stepTypeId === RegistryStepId.HUMAN_TASKS && stepSubtypeId) {
    const humanTaskFormMap: Record<string, string> = {
      [RegistryStepId.APPROVAL]: 'approval-step-form',
      [RegistryStepId.FORM_PROMPT]: 'form-prompt-step-form',
    }
    return humanTaskFormMap[stepSubtypeId]
  }

  // Logic step subtypes
  if (stepTypeId === RegistryStepId.LOGIC && stepSubtypeId) {
    const logicFormMap: Record<string, string> = {
      [RegistryStepId.LOGIC_CONDITION]: 'condition-step-form',
      [RegistryStepId.LOGIC_LOOP]: 'loop-step-form',
      [RegistryStepId.LOGIC_CONVERGE]: 'converge-step-form',
      [RegistryStepId.LOGIC_SWITCH]: 'switch-step-form',
      [RegistryStepId.LOGIC_WAIT]: 'wait-step-form',
    }
    return logicFormMap[stepSubtypeId]
  }

  // AAP Execution step subtypes
  if (stepTypeId === RegistryStepId.AAP_EXECUTION && stepSubtypeId) {
    const aapFormMap: Record<string, string> = {
      [RegistryStepId.AAP_JOB_TEMPLATE]: 'aap-job-template-form',
      [RegistryStepId.AAP_WORKFLOW_TEMPLATE]: 'aap-workflow-template-form',
    }
    return aapFormMap[stepSubtypeId]
  }

  return undefined
}
