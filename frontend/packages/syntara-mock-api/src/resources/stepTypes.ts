import type { StepTypesAPI } from '@syntara/contracts'

export type StepTypePermissionRead = StepTypesAPI['components']['schemas']['StepTypePermissionRead']
export type StepTypeBlockedBy = StepTypesAPI['components']['schemas']['StepTypeBlockedBy']

/** Registry grouping that mirrors the backend `step_types_router.py` categories. */
type NodeKindCategory = 'trigger' | 'flow_control' | 'action'

/** Label shown in tooltips, mirroring the backend `node_kind_display_label`. */
const LABELS: Record<string, string> = {
  manual_trigger: 'Manual trigger',
  scheduled_trigger: 'Schedule trigger',
  webhook_trigger: 'Webhook trigger',
  eda_trigger: 'Event-Driven Ansible trigger',
  condition: 'Conditional',
  converge: 'Converge',
  loop: 'Loop',
  switch: 'Switch',
  wait: 'Wait',
  aap_job_template: 'AAP Job Template',
  aap_workflow_job_template: 'AAP Workflow Template',
  agentic: 'Task Agent',
  approval: 'Approval',
  http_request: 'REST API',
  script_python: 'Python Script',
  script_bash: 'Bash Script',
}

/** Every grantable step type with its category, in backend `NodeType` order. */
export const STEP_TYPES: ReadonlyArray<{ kind: string; category: NodeKindCategory }> = [
  { kind: 'manual_trigger', category: 'trigger' },
  { kind: 'scheduled_trigger', category: 'trigger' },
  { kind: 'webhook_trigger', category: 'trigger' },
  { kind: 'eda_trigger', category: 'trigger' },
  { kind: 'condition', category: 'flow_control' },
  { kind: 'converge', category: 'flow_control' },
  { kind: 'loop', category: 'flow_control' },
  { kind: 'switch', category: 'flow_control' },
  { kind: 'wait', category: 'flow_control' },
  { kind: 'aap_job_template', category: 'action' },
  { kind: 'aap_workflow_job_template', category: 'action' },
  { kind: 'agentic', category: 'action' },
  { kind: 'approval', category: 'action' },
  { kind: 'http_request', category: 'action' },
  { kind: 'script_python', category: 'action' },
  { kind: 'script_bash', category: 'action' },
]

/**
 * Kinds the mock principal may not author anywhere (a global deny).
 * Mutated in place by demo scripts so the builder palette can be exercised
 * without a real deny-effect policy.
 */
export const writeDeniedStepTypes: string[] = []

/**
 * Kinds the mock principal may not author in one project (a project deny),
 * keyed by project name or UUID. Takes precedence over the global list.
 */
export const projectWriteDeniedStepTypes: Record<string, string[]> = {}

function blockedBy(kind: string): StepTypeBlockedBy {
  return { kind, label: LABELS[kind] ?? kind }
}

/** Project the step-type verdicts for the calling principal. */
export function stepTypesForCaller(projectName: string | null): StepTypePermissionRead[] {
  return STEP_TYPES.map(({ kind, category }) => {
    const projectDenied = projectName != null && (projectWriteDeniedStepTypes[projectName] ?? []).includes(kind)
    const globallyDenied = writeDeniedStepTypes.includes(kind)
    if (!projectDenied && !globallyDenied) {
      return { kind, category, can_write: true, blocked_by: null }
    }
    return { kind, category, can_write: false, blocked_by: blockedBy(kind) }
  })
}
