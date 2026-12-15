import type { Node, ReactFlowInstance } from '@xyflow/react'
import { useCallback, useMemo, type Dispatch } from 'react'

import { getActivityMetadata, useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { BuilderAction } from '../builderReducer'
import { findDuplicatePosition } from '../duplicateNodePosition'
import type { StepActionsContextValue } from '../StepActionsContext'
import type { AddNodeFromEdgeOptions } from '../types'
import { applyEdgeConnection, calculateEdgeConnection } from '../utils/edgeConnectionHelpers'

export type UseBuilderFlowInteractionHandlersOptions = {
  reactFlowInstance: ReactFlowInstance
  dispatch: Dispatch<BuilderAction>
  duplicateActivity: (nodeId: string) => void
  /** Whether the step may be duplicated. Reports the refusal itself and returns false. */
  canDuplicateActivity?: (nodeId: string) => boolean
  edgeIdToReplace: string | null
  targetNodeId: string | null
  sourceHandle: string | null | undefined
  targetHandle: string | null | undefined
  onRunStep: (nodeId: string) => void
  canEdit?: boolean
  /** Version view opens step details read-only on node click; the editable canvas only opens generic placeholders. */
  isVersionView?: boolean
}

/**
 * React Flow node/edge interaction handlers for the workflow builder canvas.
 */
export function useBuilderFlowInteractionHandlers({
  reactFlowInstance,
  dispatch,
  duplicateActivity,
  canDuplicateActivity,
  edgeIdToReplace,
  targetNodeId,
  sourceHandle,
  targetHandle,
  onRunStep,
  canEdit = true,
  isVersionView = false,
}: UseBuilderFlowInteractionHandlersOptions) {
  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node<NodeType['data']>) => {
      const isGeneric = getActivityMetadata(node.data)?.__isGeneric === true
      if (!isGeneric && !isVersionView) {
        return
      }
      dispatch({ type: 'NODE_CLICK', payload: { node, isGeneric } })
    },
    [dispatch, isVersionView]
  )

  const handleClearDesiredPosition = useCallback(
    () => dispatch({ type: 'CLEAR_NEW_NODE_DESIRED_POSITION' }),
    [dispatch]
  )

  const handleAddNodeFromEdge = useCallback(
    ({
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      edgeId,
      sourceHandle: handle,
      desiredPosition,
    }: AddNodeFromEdgeOptions) => {
      if (!canEdit) return
      let edgeTargetHandle: string | undefined = undefined
      if (edgeId) {
        const edge = reactFlowInstance.getEdge(edgeId)
        edgeTargetHandle = edge?.targetHandle ?? undefined
      }
      dispatch({
        type: 'OPEN_ADD_NODE_FROM_EDGE',
        payload: { sourceId, targetId, edgeId, handle, targetHandle: edgeTargetHandle, desiredPosition },
      })
    },
    [canEdit, dispatch, reactFlowInstance]
  )

  const handleConnectFromPanel = useCallback(
    (sourceId: string, targetId: string) => {
      if (!canEdit) return
      const params = {
        sourceId,
        targetId,
        edgeIdToReplace,
        targetNodeId,
        sourceHandle: sourceHandle ?? undefined,
        targetHandle: targetHandle ?? undefined,
        onAddNode: handleAddNodeFromEdge,
      }

      const result = calculateEdgeConnection(params, reactFlowInstance)

      applyEdgeConnection({
        result,
        params,
        targetId,
        reactFlowInstance,
        onComplete: () => {
          if (result.activityReorderTarget) {
            useWorkflowStore.getState().moveActivityBefore(targetId, result.activityReorderTarget)
          }
        },
      })
    },
    [canEdit, edgeIdToReplace, targetNodeId, sourceHandle, targetHandle, reactFlowInstance, handleAddNodeFromEdge]
  )

  const handleNodesDeleted = useCallback(
    (deletedNodeIds: string[]) => {
      if (!canEdit) return
      dispatch({ type: 'CLEAR_SELECTED_IF_DELETED', payload: deletedNodeIds })
    },
    [canEdit, dispatch]
  )

  const handleViewStepDetails = useCallback(
    (nodeId: string) => {
      const node = reactFlowInstance.getNode(nodeId)
      if (!node) return
      const isGeneric = getActivityMetadata(node.data)?.__isGeneric === true
      dispatch({
        type: 'NODE_CLICK',
        // React Flow widens getNode().data; builder state expects Node<NodeType['data']>
        payload: { node: node, isGeneric },
      })
    },
    [dispatch, reactFlowInstance]
  )

  const handleReplaceStep = useCallback(
    (nodeId: string) => {
      if (!canEdit) return
      dispatch({ type: 'OPEN_ADD_NODE_PANEL', payload: { sourceNodeId: null, replacementNodeId: nodeId } })
    },
    [canEdit, dispatch]
  )

  const handleDuplicateStep = useCallback(
    (nodeId: string) => {
      if (!canEdit) return
      if (canDuplicateActivity && !canDuplicateActivity(nodeId)) return
      const node = reactFlowInstance.getNode(nodeId)
      dispatch({ type: 'CLOSE_NODE_EDITOR' })
      if (node) {
        const allNodes = reactFlowInstance.getNodes()
        const { x, y } = findDuplicatePosition(node, allNodes)
        const nodeHeight = node.measured?.height ?? 60
        dispatch({
          type: 'SET_NEW_NODE_DESIRED_POSITION',
          payload: { x, y: y + nodeHeight / 2 },
        })
      }
      duplicateActivity(nodeId)
    },
    [canEdit, dispatch, reactFlowInstance, duplicateActivity, canDuplicateActivity]
  )

  const handleToggleStepDisabled = useCallback(
    (nodeId: string) => {
      if (!canEdit) return
      const store = useWorkflowStore.getState()
      const activities = store.currentWorkflow?.workflow.activities ?? []
      const activity = activities.find((a) => a.id === nodeId)
      if (!activity) return
      const currentDisabled = activity.settings?.disabled ?? false
      store.updateActivity(nodeId, {
        settings: { ...activity.settings, disabled: !currentDisabled },
      })
    },
    [canEdit]
  )

  const stepActionsValue = useMemo<StepActionsContextValue>(
    () => ({
      onViewDetails: handleViewStepDetails,
      onReplace: handleReplaceStep,
      onDuplicate: handleDuplicateStep,
      onRunStep,
      onToggleDisabled: handleToggleStepDisabled,
    }),
    [handleViewStepDetails, handleReplaceStep, handleDuplicateStep, onRunStep, handleToggleStepDisabled]
  )

  return {
    handleNodeClick,
    handleClearDesiredPosition,
    handleAddNodeFromEdge,
    handleConnectFromPanel,
    handleNodesDeleted,
    stepActionsValue,
  }
}
