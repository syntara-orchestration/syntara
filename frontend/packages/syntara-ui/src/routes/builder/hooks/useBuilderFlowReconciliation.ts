import { useEffect, useRef } from 'react'

import { useWorkflowStoreActions } from '../../../stores/useWorkflowStore'

import { synchronizeBuilderFlowEdges, type EdgeSynchronizationState } from './edgeSynchronization'
import { reconcileBuilderFlowNodes, type NodeUpdateTracking } from './nodeUpdates'

type NodeOptions = Parameters<typeof reconcileBuilderFlowNodes>[0]
type EdgeOptions = Parameters<typeof synchronizeBuilderFlowEdges>[0]
type Options = Pick<NodeOptions, 'initialNodes' | 'initialEdges' | 'isInitialized' | 'setNodes' | 'setEdges'> &
  Pick<EdgeOptions, 'edges' | 'isActiveExecution'> & { workflowVersion: number }

export function useBuilderFlowReconciliation({
  initialNodes,
  initialEdges,
  isInitialized,
  setNodes,
  setEdges,
  edges,
  isActiveExecution,
  workflowVersion,
}: Options) {
  const { setEdges: setStoredEdges } = useWorkflowStoreActions()
  const newlyAddedNodeIdsRef = useRef(new Set<string>())
  const nodeUpdateTrackingRef = useRef<NodeUpdateTracking>({
    previousNodeIds: new Set(initialNodes.map((node) => node.id)),
    previousInitialNodes: initialNodes,
    previousInitialEdges: initialEdges,
  })
  const nodeUpdateWorkflowVersionRef = useRef(workflowVersion)
  const edgeSyncTrackingRef = useRef<EdgeSynchronizationState>({
    lastEdgesSignature: '',
    isSyncing: false,
    isFirstSync: true,
  })

  useEffect(() => {
    if (nodeUpdateWorkflowVersionRef.current !== workflowVersion) {
      nodeUpdateWorkflowVersionRef.current = workflowVersion
      nodeUpdateTrackingRef.current = {
        previousNodeIds: new Set(initialNodes.map((node) => node.id)),
        previousInitialNodes: initialNodes,
        previousInitialEdges: initialEdges,
      }
      newlyAddedNodeIdsRef.current = new Set()
      return
    }
    reconcileBuilderFlowNodes({
      initialNodes,
      initialEdges,
      tracking: nodeUpdateTrackingRef.current,
      newlyAddedNodeIds: newlyAddedNodeIdsRef.current,
      isInitialized,
      setNodes,
      setEdges,
    })
  }, [initialNodes, initialEdges, isInitialized, setNodes, setEdges, workflowVersion])

  useEffect(() => {
    const tracking = edgeSyncTrackingRef.current
    tracking.isFirstSync = true
    tracking.lastEdgesSignature = ''
  }, [workflowVersion])

  useEffect(() => {
    synchronizeBuilderFlowEdges({
      edges,
      isInitialized,
      isActiveExecution,
      state: edgeSyncTrackingRef.current,
      setStoredEdges,
    })
  }, [edges, isInitialized, setStoredEdges, isActiveExecution])
  return newlyAddedNodeIdsRef
}
