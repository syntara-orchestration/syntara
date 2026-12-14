import { HelperText, HelperTextItem, Label } from '@patternfly/react-core'
import { TreeView, type TreeViewDataItem } from '@patternfly/react-core'
import { useCallback, useMemo } from 'react'

import { buildContextExpression } from '../../../utils/expressions/templateBuilder'
import { highlightText } from '../../../utils/highlightText'
import type { WorkflowMetadata } from '../types/workflowMetadata'

import { CopyExpressionAction, DraggableTreeLeaf } from './components/DraggableTreeLeaf'
import { DRAG_TYPE_CONTEXT, type ContextDragData } from './utils/dragTypes'

export type { WorkflowMetadata } from '../types/workflowMetadata'

type VariablesAndContextTreeProps = {
  workflowMetadata?: WorkflowMetadata
  searchTerm?: string
}

type ContextLeafProps = {
  name: string
  value: string
  contextPath: string
  searchTerm?: string
}

function ContextLeaf({ name, value, contextPath, searchTerm = '' }: Readonly<ContextLeafProps>) {
  const expression = useMemo(() => buildContextExpression(contextPath), [contextPath])

  const handleDragStart = useCallback(
    (e: React.DragEvent) => {
      const data: ContextDragData = {
        type: DRAG_TYPE_CONTEXT,
        contextPath,
      }
      e.dataTransfer.setData('application/json', JSON.stringify(data))
      e.dataTransfer.setData('text/plain', expression)
      e.dataTransfer.effectAllowed = 'copy'
    },
    [contextPath, expression]
  )

  return (
    <DraggableTreeLeaf
      label={highlightText(`T ${name}`, searchTerm)}
      secondaryText={highlightText(value, searchTerm)}
      onDragStart={handleDragStart}
    />
  )
}

function makeRuntimeField(id: string, fieldName: string, contextPath: string, searchTerm: string): TreeViewDataItem {
  return {
    id,
    name: (
      <ContextLeaf
        name={fieldName}
        value="[resolved at execution time]"
        contextPath={contextPath}
        searchTerm={searchTerm}
      />
    ),
    action: <CopyExpressionAction expressionText={buildContextExpression(contextPath)} />,
    hasBadge: false,
  }
}

function makeWorkflowField(fieldName: string, value: string, searchTerm: string): TreeViewDataItem {
  const contextPath = `workflow_context.workflow.${fieldName}`
  return {
    id: `wf-${fieldName}`,
    name: <ContextLeaf name={fieldName} value={value} contextPath={contextPath} searchTerm={searchTerm} />,
    action: <CopyExpressionAction expressionText={buildContextExpression(contextPath)} />,
    hasBadge: false,
  }
}

function greyLabel(text: string, searchTerm: string) {
  return (
    <Label isCompact color="grey">
      {highlightText(text, searchTerm)}
    </Label>
  )
}

export function VariablesAndContextTree({ workflowMetadata, searchTerm = '' }: Readonly<VariablesAndContextTreeProps>) {
  const noWf = '[no workflow loaded]'

  const treeData = useMemo(
    (): TreeViewDataItem[] => [
      {
        id: 'vars',
        name: greyLabel('{} $vars', searchTerm),
        defaultExpanded: true,
        hasBadge: false,
        children: [
          {
            id: 'vars-desc',
            name: (
              <HelperText>
                <HelperTextItem variant="indeterminate">
                  {highlightText('Create variables that can be used across workflows here', searchTerm)}
                </HelperTextItem>
              </HelperText>
            ),
            hasBadge: false,
          },
        ],
      },
      {
        id: 'workflow-context',
        name: greyLabel('{} workflow_context', searchTerm),
        defaultExpanded: true,
        hasBadge: false,
        children: [
          makeRuntimeField('wc-now', 'now', 'workflow_context.now', searchTerm),
          makeRuntimeField('wc-today', 'today', 'workflow_context.today', searchTerm),
          {
            id: 'wc-workflow',
            name: greyLabel('{} workflow', searchTerm),
            defaultExpanded: true,
            hasBadge: false,
            children: [
              makeWorkflowField('name', workflowMetadata?.name ?? noWf, searchTerm),
              makeWorkflowField('id', workflowMetadata?.id ?? noWf, searchTerm),
              makeWorkflowField('version', workflowMetadata ? String(workflowMetadata.version) : noWf, searchTerm),
              makeWorkflowField('published', workflowMetadata ? String(workflowMetadata.published) : noWf, searchTerm),
              makeWorkflowField('author', workflowMetadata?.author ?? noWf, searchTerm),
            ],
          },
          {
            id: 'wc-execution',
            name: greyLabel('{} execution', searchTerm),
            defaultExpanded: true,
            hasBadge: false,
            children: [
              makeRuntimeField('wc-exec-id', 'id', 'workflow_context.execution.id', searchTerm),
              makeRuntimeField('wc-exec-mode', 'mode', 'workflow_context.execution.mode', searchTerm),
              makeRuntimeField('wc-exec-created-by', 'created_by', 'workflow_context.execution.created_by', searchTerm),
              makeRuntimeField('wc-exec-created-at', 'created_at', 'workflow_context.execution.created_at', searchTerm),
              makeRuntimeField(
                'wc-exec-version-id',
                'workflow_version_id',
                'workflow_context.execution.workflow_version_id',
                searchTerm
              ),
            ],
          },
        ],
      },
    ],
    [searchTerm, workflowMetadata]
  )

  return <TreeView data={treeData} aria-label="Variables and context" />
}
