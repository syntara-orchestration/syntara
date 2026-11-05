import { useReactFlow } from '@xyflow/react'
import { useEffect, useMemo, useRef } from 'react'

import {
  useWorkflowStore,
  selectCurrentWorkflow,
  selectWorkflowVersion,
  selectPositionUndoVersion,
  selectEdges,
  selectTriggers,
  selectActivities,
} from '../../stores/useWorkflowStore'
import { parseCompositeKey } from '../workflows/execution/utils/activityState'
import { useExecutionStore, selectRetryReplayBaseline } from '../workflows/stores/useExecutionStore'

import { ActiveExecutionContext } from './ActiveExecutionContext'
import { BuilderFlowCanvas } from './BuilderFlowCanvas'
import { useBuilderFlowExecutionContext } from './hooks/useBuilderFlowExecutionContext'
import { useBuilderFlowGraph } from './hooks/useBuilderFlowGraph'
import { useBuilderFlowProjection } from './hooks/useBuilderFlowProjection'
import { useBuilderFlowReconciliation } from './hooks/useBuilderFlowReconciliation'
import { useBuilderFlowSideEffects } from './hooks/useBuilderFlowSideEffects'
import { useCanvasInteractions } from './hooks/useCanvasInteractions'
import { useConnectionHandlers } from './hooks/useConnectionHandlers'
import { restoreNodePositions, usePositionEventHandlers } from './hooks/usePositionEventHandlers'
import { useWorkflowGraphInit } from './hooks/useWorkflowGraphInit'
import { useWorkflowInitialization } from './hooks/useWorkflowInitialization'
import type { BuilderFlowProps } from './types'

const EMPTY_RETRY_PREVIEW_POINT_IDS: readonly string[] = []

function clearBuilderFlowUndoHistory() {
  const temporal = useWorkflowStore.temporal.getState()
  if (useWorkflowStore.getState()._preserveHistoryOnLayout) {
    useWorkflowStore.setState({ _preserveHistoryOnLayout: false })
  } else {
    temporal.pause()
    temporal.clear()
  }
  setTimeout(() => temporal.resume(), 200)
}

export function BuilderFlow(props: BuilderFlowProps) {
  const {
    workflowId,
    canEdit = true,
    panelOpen,
    activeEdgeButtonNodeId,
    activeEdgeButtonHandle,
    activeEdgeId,
    executionStatus,
    copiedRunActivityIds,
    retryPreviewPointIds = EMPTY_RETRY_PREVIEW_POINT_IDS,
    onNodeClick,
    onAddNodeFromEdge,
    onNodesDeleted,
    disableDeleteKey,
    disableSpacePanning,
    readOnly: readOnlyProp,
    newNodeDesiredPosition,
    onClearDesiredPosition,
    selectedActivityId,
    validationErrors,
  } = props

  const workflowVersion = useWorkflowStore(selectWorkflowVersion)
  const positionUndoVersion = useWorkflowStore(selectPositionUndoVersion)
  const currentWorkflow = useWorkflowStore(selectCurrentWorkflow)
  const storedEdges = useWorkflowStore(selectEdges)
  const triggers = useWorkflowStore(selectTriggers)
  const activities = useWorkflowStore(selectActivities)
  const activityStates = useExecutionStore((state) => state.activityStates)
  const replayBaselineAt = useExecutionStore(selectRetryReplayBaseline)
  const reactFlowInstance = useReactFlow()
  const containerRef = useRef<HTMLDivElement>(null)

  const {
    isExecutionView,
    effectiveExecutionStatus,
    isActiveExecution,
    isReadOnly,
    buttonEdgeExecutionStatus,
    preResolvedNodes,
  } = useBuilderFlowExecutionContext({ executionStatus, readOnlyProp, canEdit })

  const { nodes: initialNodes, edges: initialEdges } = useBuilderFlowGraph({
    currentWorkflow,
    triggers,
    activities,
    storedEdges,
    workflowVersion,
  })

  const { nodes, edges, setNodes, setEdges, isDeletingRef } = useWorkflowGraphInit({
    workflowId,
    workflowVersion,
    initialNodes,
    initialEdges,
  })

  // The preview API identifies exact restart points, including loop iteration IDs.
  // The execution canvas has one node per base activity, so anchor the retry marker
  // to its base node without changing graph state or inferring downstream rerun nodes.
  const retryPreviewBaseIds = useMemo(
    () => new Set(retryPreviewPointIds.map((pointId) => parseCompositeKey(pointId).baseId)),
    [retryPreviewPointIds]
  )
  const retryPreviewNodeIds = useMemo(
    () => nodes.filter((node) => retryPreviewBaseIds.has(node.id)).map((node) => node.id),
    [nodes, retryPreviewBaseIds]
  )
  const positionUndoVersionRef = useRef(positionUndoVersion)

  useEffect(() => {
    if (positionUndoVersion === positionUndoVersionRef.current) return
    positionUndoVersionRef.current = positionUndoVersion
    const positions = useWorkflowStore.getState().nodePositions
    if (Object.keys(positions).length === 0) return
    setNodes((previousNodes) => restoreNodePositions(previousNodes, positions, currentWorkflow?.triggers ?? []))
  }, [positionUndoVersion, currentWorkflow?.triggers, setNodes])

  const { onNodeDragStart, onNodeDrag, onNodeDragStop, onLayout } = usePositionEventHandlers(
    nodes,
    edges,
    setNodes,
    setEdges
  )

  const { isInitialized } = useWorkflowInitialization({
    nodes,
    workflowVersion,
    onLayout,
    onAfterInitialLayout: clearBuilderFlowUndoHistory,
  })

  const { fitView, screenToFlowPosition } = reactFlowInstance
  const { onNodesChange, onEdgesChange, pendingEdge, setPendingEdge, isValidConnection } = useCanvasInteractions({
    isReadOnly,
    edges,
    nodes,
    panelOpen,
    fitView,
    isInitialized,
    setNodes,
    setEdges,
  })

  const projectedGraph = useBuilderFlowProjection({
    nodes,
    edges,
    isInitialized,
    selectedActivityId,
    activeEdgeId,
    activeEdgeButtonNodeId,
    activeEdgeButtonHandle,
    onAddNodeFromEdge,
    pendingEdge,
    buttonEdgeExecutionStatus,
    isReadOnly,
    effectiveExecutionStatus,
    isExecutionDetailView: isExecutionView,
    currentWorkflow,
    activityStates,
    storedEdges,
    triggers: triggers ?? [],
    preResolvedNodes,
    copiedRunActivityIds,
    replayBaselineAt,
    validationErrors,
  })

  const { onConnect, onConnectStart, onConnectEnd } = useConnectionHandlers({
    nodes,
    edges,
    onAddNodeFromEdge,
    setNodes,
    setEdges,
    setPendingEdge,
    screenToFlowPosition,
  })

  const newlyAddedNodeIdsRef = useBuilderFlowReconciliation({
    initialNodes,
    initialEdges,
    isInitialized,
    setNodes,
    setEdges,
    edges,
    isActiveExecution,
    workflowVersion,
  })

  const { onNodesDelete } = useBuilderFlowSideEffects({
    graph: {
      nodes,
      edges,
      setNodes,
      setEdges,
      newlyAddedNodeIdsRef,
      isDeletingRef,
    },
    workflow: {
      storedEdges,
      isInitialized,
    },
    panel: {
      newNodeDesiredPosition,
      onClearDesiredPosition,
    },
    callbacks: {
      onAddNodeFromEdge,
      onNodesDeleted,
    },
    refs: {
      containerRef,
      reactFlowInstance,
    },
  })

  const resolvedOnNodeClick = !canEdit && !isExecutionView ? undefined : onNodeClick

  return (
    <ActiveExecutionContext.Provider value={isActiveExecution}>
      <BuilderFlowCanvas
        containerRef={containerRef}
        readOnlyProp={readOnlyProp}
        effectiveExecutionStatus={effectiveExecutionStatus}
        isReadOnly={isReadOnly}
        retryPreviewNodeIds={retryPreviewNodeIds}
        nodes={projectedGraph.nodes}
        edges={projectedGraph.edges}
        onNodesChange={onNodesChange}
        onNodeDragStart={isReadOnly ? undefined : onNodeDragStart}
        onNodeDrag={isReadOnly ? undefined : onNodeDrag}
        onNodeDragStop={isReadOnly ? undefined : onNodeDragStop}
        onEdgesChange={onEdgesChange}
        onNodesDelete={isReadOnly ? undefined : onNodesDelete}
        onNodeClick={resolvedOnNodeClick}
        onConnect={isReadOnly ? undefined : onConnect}
        onConnectStart={isReadOnly ? undefined : onConnectStart}
        onConnectEnd={isReadOnly ? undefined : onConnectEnd}
        isValidConnection={isValidConnection}
        disableDeleteKey={disableDeleteKey}
        disableSpacePanning={disableSpacePanning}
        onLayout={onLayout}
      />
    </ActiveExecutionContext.Provider>
  )
}
