import { useMemo } from 'react'

import { useStepTypesQuery, type BlockedStepType } from '../../hooks/useStepTypesQuery'
import { areStepTypeDenialsProjectScoped, workflowStepTypeWriteDeniedMessage } from '../../utils/nodeKindDenials'

const STEP_TYPE_LABELS: Record<string, string> = {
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
  script: 'Script',
  script_python: 'Python Script',
  script_bash: 'Bash Script',
}

/**
 * A blocked step type as the hook reports it: the step type's own name, never
 * the policy that denies it, plus whether that deny is scoped to the
 * evaluated project.
 */
export type { BlockedStepType }

export type StepTypePermissions = {
  canAuthor: boolean
  blockedStepTypes: BlockedStepType[]
  isProjectScoped?: boolean
  isChecking: boolean
  isError: boolean
  retry: () => Promise<void>
}

export function getStepTypePermissionMessage(
  permissions: Pick<StepTypePermissions, 'blockedStepTypes' | 'isChecking' | 'isError' | 'isProjectScoped'>
): string {
  if (permissions.isError) return 'Unable to check step-type permissions. Retry the check.'
  if (permissions.isChecking) return 'Checking step-type permissions.'
  return permissions.blockedStepTypes.length
    ? workflowStepTypeWriteDeniedMessage(permissions.isProjectScoped)
    : 'Step-type permission is required.'
}

function getStepTypeDisplayName(kind: string): string {
  return STEP_TYPE_LABELS[kind] ?? kind.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getStepTypesFromDefinition(definition: Record<string, unknown> | undefined): string[] | undefined {
  if (!definition || typeof definition !== 'object') return undefined
  const types = new Set<string>()
  for (const collection of ['nodes', 'triggers']) {
    const items = definition[collection]
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!isRecord(item)) continue
      const type = item.type
      if (typeof type === 'string') types.add(type)
    }
  }
  return [...types].sort((a, b) => a.localeCompare(b))
}

/**
 * Whether the caller may author every step type a workflow uses, in its project.
 *
 * The verdicts come from one `GET /step_types` request for the project, which
 * covers every registered step type, so the number of requests does not grow
 * with the number of types in the workflow. A type the registry doesn't know
 * is a validation problem (the API flags it), not a permission decision: it
 * neither blocks authoring nor needs a check of its own.
 */
export function useStepTypePermissions(
  stepTypes: string[] | null | undefined,
  resourceProject: string | undefined,
  options: { enabled?: boolean; retryContext?: () => Promise<unknown> } = {}
): StepTypePermissions {
  const enabled = options.enabled !== false
  const hasContext = stepTypes !== null && stepTypes !== undefined
  const canCheck = enabled && hasContext && Boolean(resourceProject)
  const kinds = useMemo(() => [...new Set(stepTypes ?? [])].sort((a, b) => a.localeCompare(b)), [stepTypes])
  const { query, nodeKindByKind, isLoading, isUnavailable } = useStepTypesQuery(resourceProject, {
    enabled: canCheck,
    retry: false,
  })

  // A refetch of an unavailable registry counts as checking, so the retry
  // action gives in-flight feedback instead of leaving the error state up.
  const isChecking = canCheck && (isLoading || (isUnavailable && query.isFetching))
  const isError = enabled && (!canCheck || (!isChecking && isUnavailable))
  const blockedStepTypes =
    canCheck && !isChecking && !isError
      ? kinds.flatMap((kind) => {
          const verdict = nodeKindByKind.get(kind)
          if (verdict?.can_write !== false) return []
          return [
            {
              kind,
              label: verdict.blocked_by?.label ?? getStepTypeDisplayName(kind),
              is_project_scoped: verdict.blocked_by?.is_project_scoped === true,
            },
          ]
        })
      : []
  const retry = async () => {
    if (!hasContext || !resourceProject) {
      await options.retryContext?.()
      return
    }
    await query.refetch()
  }

  return {
    canAuthor: !enabled || (canCheck && !isChecking && !isError && blockedStepTypes.length === 0),
    blockedStepTypes,
    isProjectScoped: !isChecking && !isError && areStepTypeDenialsProjectScoped(blockedStepTypes),
    isChecking,
    isError,
    retry,
  }
}
