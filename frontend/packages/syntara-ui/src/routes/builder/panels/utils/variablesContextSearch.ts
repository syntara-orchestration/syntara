import { countTextMatches } from '../../../../utils/highlightText'
import type { WorkflowMetadata } from '../../types/workflowMetadata'

const RUNTIME_PLACEHOLDER = '[resolved at execution time]'
const NO_WORKFLOW = '[no workflow loaded]'

/** Text rendered in VariablesAndContextTree (labels and values only, not copy paths). */
function variablesContextSearchableTexts(metadata?: WorkflowMetadata): string[] {
  const noWf = NO_WORKFLOW
  const runtime = RUNTIME_PLACEHOLDER

  const workflowFieldStrings = (['name', 'id', 'version', 'published', 'author'] as const).flatMap((fieldName) => {
    let value: string
    switch (fieldName) {
      case 'name':
        value = metadata?.name ?? noWf
        break
      case 'id':
        value = metadata?.id ?? noWf
        break
      case 'version':
        value = metadata ? String(metadata.version) : noWf
        break
      case 'published':
        value = metadata ? String(metadata.published) : noWf
        break
      case 'author':
        value = metadata?.author ?? noWf
        break
    }
    return [`T ${fieldName}`, value]
  })

  const executionFieldNames = ['id', 'mode', 'created_by', 'created_at', 'workflow_version_id'] as const

  return [
    '{} $vars',
    'Create variables that can be used across workflows here',
    '{} workflow_context',
    'T now',
    runtime,
    'T today',
    runtime,
    '{} workflow',
    ...workflowFieldStrings,
    '{} execution',
    ...executionFieldNames.flatMap((fieldName) => [`T ${fieldName}`, runtime]),
  ]
}

export function countVariablesContextMatches(metadata: WorkflowMetadata | undefined, searchTerm: string): number {
  if (!searchTerm.trim()) return 0
  return variablesContextSearchableTexts(metadata).reduce(
    (total, text) => total + countTextMatches(text, searchTerm),
    0
  )
}
