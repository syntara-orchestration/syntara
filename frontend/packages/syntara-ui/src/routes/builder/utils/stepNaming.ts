import { ExecutorTypeEnum } from '@syntara/contracts'

import { RegistryStepId } from '../../../constants/registryStepIds'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { generateUUID } from '../../../utils/generateUUID'

function getExistingStepNames(): string[] {
  const workflow = useWorkflowStore.getState().currentWorkflow
  const activities = workflow?.workflow?.activities ?? []
  const triggers = workflow?.triggers ?? []

  const activityNames = activities
    .map((activity) => activity.name)
    .filter((name): name is string => Boolean(name?.trim()))

  const triggerNames = triggers
    .map((trigger) => (trigger as { name?: string }).name)
    .filter((name): name is string => Boolean(name?.trim()))

  return [...activityNames, ...triggerNames]
}

function generateRandomSuffix(): string {
  return generateUUID().replace(/-/g, '').slice(0, 8)
}

export function makeUniqueName(baseName: string, existingNames: string[]): string {
  const normalizedBaseName = baseName.trim()
  if (!normalizedBaseName) {
    return `Step-${generateRandomSuffix()}`
  }

  const existingSet = new Set(existingNames)
  if (!existingSet.has(normalizedBaseName)) {
    return normalizedBaseName
  }

  let suffix = 2
  let candidate = `${normalizedBaseName}${suffix}`
  while (existingSet.has(candidate)) {
    suffix += 1
    candidate = `${normalizedBaseName}${suffix}`
  }

  return candidate
}

export function getStepDisplayName(baseName: string, requestedName?: string): string {
  const trimmedRequestedName = requestedName?.trim()
  const existingNames = getExistingStepNames()

  if (trimmedRequestedName) {
    return makeUniqueName(trimmedRequestedName, existingNames)
  }

  return makeUniqueName(baseName, existingNames)
}

export function getStepDisplayNameForNode(nodeId: string | undefined, nodeName: unknown): string | undefined {
  if (!nodeId) {
    return undefined
  }
  return getStepDisplayName(typeof nodeName === 'string' ? nodeName : nodeId)
}

export function getStepDisplayNameForEdit(
  baseName: string,
  requestedName: string | undefined,
  currentName: string | undefined
): string {
  const trimmedRequestedName = requestedName?.trim()
  const trimmedCurrentName = currentName?.trim()
  const existingNames = trimmedCurrentName
    ? getExistingStepNames().filter((name) => name !== trimmedCurrentName)
    : getExistingStepNames()

  if (trimmedRequestedName) {
    return makeUniqueName(trimmedRequestedName, existingNames)
  }

  return makeUniqueName(baseName, existingNames)
}

export function getDefaultStepBaseName({
  stepTypeId,
  stepSubtypeId,
  initialData,
  label,
}: {
  stepTypeId: string
  stepSubtypeId?: string | null
  initialData?: Record<string, unknown>
  label?: string
}): string {
  if (stepTypeId === RegistryStepId.TRIGGER) return 'Trigger'

  if (stepTypeId === RegistryStepId.LOGIC) {
    const logicType = initialData?.logicType as string | undefined
    const logicLabels: Record<string, string> = { condition: 'Condition', loop: 'Loop', switch: 'Switch', wait: 'Wait' }
    return (logicType && logicLabels[logicType]) ?? 'Converge'
  }

  if (stepTypeId === RegistryStepId.ACTION) {
    const executor = initialData?.executor as string | undefined
    if (executor === ExecutorTypeEnum.HTTP_REQUEST) return 'REST API'
    if (executor === ExecutorTypeEnum.SCRIPT_BASH) return 'Bash Script'
    if (executor === ExecutorTypeEnum.SCRIPT_PYTHON) return 'Python Script'
  }

  if (stepSubtypeId) {
    return label ?? stepSubtypeId
  }

  return label ?? stepTypeId
}
