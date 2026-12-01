import { countTextMatches } from '../../../../utils/highlightText'
import type { WorkflowMetadata } from '../../types/workflowMetadata'

const RUNTIME_PLACEHOLDER = '[resolved at execution time]'
const NO_WORKFLOW = '[no workflow loaded]'

/** Strings rendered in the Variables and context tree (labels, values, helper copy). */
function variablesContextSearchStrings(metadata?: WorkflowMetadata): string[] {
  return [
    'Create variables that can be used across workflows here',
    RUNTIME_PLACEHOLDER,
    NO_WORKFLOW,
    '$vars',
    'vars',
    'workflow_context',
    'workflow',
    'execution',
    'now',
    'today',
    'name',
    'id',
    'version',
    'published',
    'author',
    'mode',
    'created_by',
    'created_at',
    'workflow_version_id',
    metadata?.name ?? NO_WORKFLOW,
    metadata?.id ?? NO_WORKFLOW,
    metadata ? String(metadata.version) : NO_WORKFLOW,
    metadata ? String(metadata.published) : NO_WORKFLOW,
    metadata?.author ?? NO_WORKFLOW,
    'workflow_context.now',
    'workflow_context.today',
    'workflow_context.workflow.name',
    'workflow_context.workflow.id',
    'workflow_context.workflow.version',
    'workflow_context.workflow.published',
    'workflow_context.workflow.author',
    'workflow_context.execution.id',
    'workflow_context.execution.mode',
    'workflow_context.execution.created_by',
    'workflow_context.execution.created_at',
    'workflow_context.execution.workflow_version_id',
  ]
}

export function countVariablesContextMatches(metadata: WorkflowMetadata | undefined, searchTerm: string): number {
  if (!searchTerm.trim()) return 0
  return variablesContextSearchStrings(metadata).reduce((total, text) => total + countTextMatches(text, searchTerm), 0)
}
