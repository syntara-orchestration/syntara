import type { WorkflowAPI } from '@syntara/contracts'

type NodeKindDenial = Pick<WorkflowAPI.components['schemas']['BlockedStepType'], 'kind' | 'label' | 'reason'>

function denialBody(error: unknown, visited = new Set<object>()): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object' || visited.has(error)) return undefined
  visited.add(error)
  if ('code' in error && error.code === 'NODE_KIND_WRITE_DENIED') return error
  for (const key of ['cause', 'data']) {
    if (key in error) {
      const body = denialBody(Reflect.get(error, key), visited)
      if (body) return body
    }
  }
  return undefined
}

export function isNodeKindWriteDeniedError(error: unknown): boolean {
  return denialBody(error) !== undefined
}

export function stepTypeProjectQualifier(isProjectScoped = false): string {
  return isProjectScoped ? ' in this project' : ''
}

export function stepTypeWriteDeniedMessage(isProjectScoped: boolean): string {
  return `Your assigned policies don't allow you to write one or more steps${stepTypeProjectQualifier(isProjectScoped)}.`
}

export function workflowStepTypeWriteDeniedMessage(isProjectScoped = false, workflowName?: string): string {
  const subject = workflowName ? `The workflow "${workflowName}"` : 'This workflow'
  return `${subject} contains step types that your assigned policies don't allow you to edit${stepTypeProjectQualifier(isProjectScoped)}.`
}

export function stepTypesReadOnlyAnnouncement(isProjectScoped = false): string {
  return `Editing is unavailable. This workflow is read-only because it contains step types that your assigned policies don't allow you to edit${stepTypeProjectQualifier(isProjectScoped)}.`
}

export function areStepTypeDenialsProjectScoped(
  denials: ReadonlyArray<{ is_project_scoped?: boolean } | undefined | null>
): boolean {
  return denials.length > 0 && denials.every((denial) => denial?.is_project_scoped === true)
}

export function importStepTypeWriteDeniedMessage(isProjectScoped: boolean): string {
  return `This workflow includes one or more steps that your assigned policies don't allow you to write${stepTypeProjectQualifier(isProjectScoped)}.`
}

export function getImportStepTypeWriteDeniedMessage(error: unknown): string | undefined {
  const denial = denialBody(error)
  return denial ? importStepTypeWriteDeniedMessage(denial.is_project_scoped === true) : undefined
}

export function extractNodeKindDenials(error: unknown): NodeKindDenial[] {
  const blocked = denialBody(error)?.blocked_step_types
  if (!Array.isArray(blocked)) return []
  return blocked.filter(
    (item: unknown): item is NodeKindDenial =>
      !!item &&
      typeof item === 'object' &&
      'kind' in item &&
      typeof item.kind === 'string' &&
      item.kind.trim().length > 0 &&
      'label' in item &&
      typeof item.label === 'string' &&
      item.label.trim().length > 0 &&
      'reason' in item &&
      (item.reason === 'explicit_deny' || item.reason === 'no_matching_allow')
  )
}

/** Comma-joined display labels of blocked step types, e.g. "Script, REST API". */
export function formatStepTypeLabels(blockedStepTypes: readonly { label: string }[]): string {
  return blockedStepTypes.map(({ label }) => label).join(', ')
}

export function isProjectScopedStepTypeWriteDenial(error: unknown): boolean {
  return denialBody(error)?.is_project_scoped === true
}

export function blockedStepTypesMessage(labels: readonly string[], isProjectScoped = false): string {
  return `Blocked step types${stepTypeProjectQualifier(isProjectScoped)}: ${labels.join(', ')}.`
}

export function getNodeKindWriteDeniedMessage(error: unknown, project = false): string | undefined {
  const blocked = extractNodeKindDenials(error)
  if (blocked.length === 0) return undefined
  const labels = formatStepTypeLabels(blocked)
  const subject = project ? 'This project includes workflows with' : 'This workflow includes'
  const qualifier = stepTypeProjectQualifier(isProjectScopedStepTypeWriteDenial(error))
  return `${subject} ${labels} steps, but your assigned policies don't allow you to write them${qualifier}.`
}
