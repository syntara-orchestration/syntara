import type { Activity } from '@syntara/contracts'

import type { EdgeConnection } from '../../../types/edge'
import type { ValidationContext, ValidationError } from '../types'

/** Reference-mode sub-workflow node type (mirrors copyWorkflowGraph + backend NodeType.SUB_WORKFLOW). */
const SUB_WORKFLOW_NODE_TYPE = 'sub_workflow'

/**
 * Flags a `sub_workflow` step whose target is the workflow being edited — a direct
 * self-reference that would make the workflow invoke itself. Mirrors the backend publish
 * validator (`validate_self_referencing_subworkflows`): same node-type filter, target
 * extraction (`parameters.workflow_id`), error severity, step-name fallback and message, so
 * Verify and Publish read identically. Only the direct self-reference is covered here;
 * indirect/transitive cycles are out of scope.
 *
 * Requires the current workflow id from context. Without it (a brand-new workflow that has no
 * id yet) the check is skipped — a self-reference is impossible before the workflow has an id.
 */
export function validateNoSelfReferencingSubworkflow(
  activities: Activity[],
  _edges: EdgeConnection[],
  context?: ValidationContext
): ValidationError[] {
  const currentWorkflowId = context?.currentWorkflowId
  if (!currentWorkflowId) return []

  const errors: ValidationError[] = []
  for (const activity of activities) {
    if (activity.type !== SUB_WORKFLOW_NODE_TYPE) continue
    const parameters = activity.parameters as { workflow_id?: unknown } | undefined
    const referenced = typeof parameters?.workflow_id === 'string' ? parameters.workflow_id : ''
    if (referenced && referenced === currentWorkflowId) {
      const stepName = activity.name || activity.id || 'a sub-workflow step'
      errors.push({
        id: `self-referencing-subworkflow-${activity.id}`,
        severity: 'error',
        rule: 'no-self-referencing-subworkflow',
        message: `Sub-workflow step "${stepName}" references the workflow it belongs to, which would make the workflow call itself. Point it at a different published workflow before publishing.`,
        nodeId: activity.id,
        suggestion: 'Select a different published workflow for this sub-workflow step.',
      })
    }
  }
  return errors
}
