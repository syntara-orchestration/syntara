import { Flex, FlexItem } from '@patternfly/react-core'
import type { FormDefinition } from '@syntara/contracts'
import type { Node } from '@xyflow/react'
import { memo, useCallback } from 'react'

import { useDocLink } from '../../../utils/docs/useDocLink'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { ValidationError } from '../builderReducer'
import { StepDetailsPanel } from '../StepDetailsPanel'
import { VersionViewProvider } from '../VersionViewProvider'
import type { WorkflowMetadata } from '../types/workflowMetadata'
import { resolveStepDocKey } from '../utils/resolveStepDocKey'
import { useIsVersionView } from '../VersionViewContext'

type StepEditorOverlayProps = {
  isOpen: boolean
  mode: 'add' | 'edit' | null
  selectedNode: Node<NodeType['data']> | null
  stepTypeId: string | null
  stepSubtypeId: string | null
  sourceNodeId: string | null
  replacementNodeId: string | null
  executionId?: string | null
  workflowId?: string | null
  onConnect: (sourceId: string, targetId: string) => void
  onClose: () => void
  projectId?: string
  onNavigateToStep?: (nodeId: string) => void
  onAddStep?: (sourceNodeId: string, sourceHandle?: string) => void
  workflowMetadata?: WorkflowMetadata
  onRunStep?: () => void
  onStepAdded?: () => void
  validationErrors?: ValidationError[]
  onFormDefinitionCommitted?: (nodeId: string, formDefinition: FormDefinition) => void
  canEdit?: boolean
  readOnly?: boolean
}

/**
 * Moves focus into the step editor when it opens, and back to the control that opened it when it closes,
 * unless something else has taken focus by then.
 */
function useStepEditorFocus() {
  return useCallback((panel: HTMLDivElement) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.focus()
    return () => {
      // After the closing commit, which also makes the canvas focusable again.
      queueMicrotask(() => {
        const focusWasLost = document.activeElement === null || document.activeElement === document.body
        if (focusWasLost && opener?.isConnected) opener.focus()
      })
    }
  }, [])
}

export const StepEditorOverlay = memo(function StepEditorOverlay(props: StepEditorOverlayProps) {
  const isVersionView = useIsVersionView()
  const {
    isOpen,
    mode,
    selectedNode,
    stepTypeId,
    stepSubtypeId,
    sourceNodeId,
    replacementNodeId,
    executionId,
    workflowId,
    onConnect,
    onClose,
    projectId,
    onNavigateToStep,
    onAddStep,
    workflowMetadata,
    onRunStep,
    onStepAdded,
    validationErrors,
    onFormDefinitionCommitted,
    canEdit = true,
    readOnly = false,
  } = props
  const isReadOnly = readOnly || isVersionView
  const focusStepEditor = useStepEditorFocus()

  const isPanelReadOnly = isReadOnly || !canEdit
  let readOnlyReason: 'version' | 'permission' | undefined
  if (isVersionView) {
    readOnlyReason = 'version'
  } else if (!canEdit) {
    readOnlyReason = 'permission'
  }

  const stepDocKey = resolveStepDocKey({ mode, stepTypeId, stepSubtypeId, selectedNode })
  // Hook must run unconditionally; ignore the result when this step has no docs.
  const resolvedDocLink = useDocLink(stepDocKey ?? 'builder')
  const stepDocLink = stepDocKey === null ? undefined : resolvedDocLink

  if (!isOpen) return null

  return (
    <Flex
      ref={focusStepEditor}
      role="region"
      aria-label="Step editor"
      tabIndex={-1}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 2,
      }}
    >
      <FlexItem grow={{ default: 'grow' }} style={{ minWidth: 0, height: '100%' }}>
        <VersionViewProvider value={isPanelReadOnly}>
          <StepDetailsPanel
            mode={mode === 'edit' ? 'edit' : 'add'}
            node={mode === 'edit' ? (selectedNode ?? undefined) : undefined}
            stepTypeId={mode === 'add' ? stepTypeId : null}
            stepSubtypeId={mode === 'add' ? stepSubtypeId : null}
            sourceNodeId={sourceNodeId}
            replacementNodeId={replacementNodeId}
            executionId={executionId}
            workflowId={workflowId}
            onConnect={onConnect}
            onClose={onClose}
            projectId={projectId}
            onNavigateToStep={onNavigateToStep}
            onAddStep={onAddStep}
            docLink={stepDocLink}
            workflowMetadata={workflowMetadata}
            onRunStep={isPanelReadOnly ? undefined : onRunStep}
            readOnly={isPanelReadOnly}
            readOnlyReason={readOnlyReason}
            onStepAdded={onStepAdded}
            validationErrors={validationErrors}
            onFormDefinitionCommitted={onFormDefinitionCommitted}
          />
        </VersionViewProvider>
      </FlexItem>
    </Flex>
  )
})
