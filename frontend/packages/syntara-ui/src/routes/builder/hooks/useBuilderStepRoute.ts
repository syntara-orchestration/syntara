import { useNavigate } from '@tanstack/react-router'
import type { Node, ReactFlowInstance } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, type Dispatch } from 'react'

import { getActivityMetadata } from '../../../stores/useWorkflowStore'
import { detachPromise } from '../../../utils/detachPromise'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { BuilderAction } from '../builderReducer'
import {
  focusWorkflowCanvasStep,
  resolveFlowNodeIdForStableStep,
  resolveStableStepId,
} from '../utils/builderStepRouteIds'

type BuilderEditSearch = {
  fromExecution?: string
  linkExecution?: string
}

type UseBuilderStepRouteOptions = Readonly<{
  workflowId: string | null
  isNew: boolean
  routeStepId: string | undefined
  selectedNode: Node<NodeType['data']> | null
  stepEditorMode: 'add' | 'edit' | null
  isStepEditorOpen: boolean
  addStepPanelOpen: boolean
  nodesInitialized: boolean
  triggers: Array<{ id: string }>
  reactFlowInstance: ReactFlowInstance
  dispatch: Dispatch<BuilderAction>
  onCloseStepEditor: () => void
}>

function stepEditorShowsStableStep(
  selectedNode: Node<NodeType['data']> | null,
  stepEditorMode: 'add' | 'edit' | null,
  stableStepId: string,
  triggers: Array<{ id: string }>
): boolean {
  if (stepEditorMode !== 'edit' || !selectedNode) {
    return false
  }
  return resolveStableStepId(selectedNode.id, triggers) === stableStepId
}

/** Panel moved via next/prev controls; URL has not updated yet. */
function isUiAheadOfRouteStep(
  selectedStableStepId: string,
  currentRouteStepId: string,
  previousRouteStepIdInUrl: string | undefined
): boolean {
  return (
    selectedStableStepId !== currentRouteStepId &&
    previousRouteStepIdInUrl !== undefined &&
    previousRouteStepIdInUrl === currentRouteStepId
  )
}

export function useBuilderStepRoute(options: UseBuilderStepRouteOptions) {
  const {
    workflowId,
    isNew,
    routeStepId,
    selectedNode,
    stepEditorMode,
    isStepEditorOpen,
    addStepPanelOpen,
    nodesInitialized,
    triggers,
    reactFlowInstance,
    dispatch,
    onCloseStepEditor,
  } = options

  const navigate = useNavigate()
  const routeSyncRef = useRef(false)
  const leavingStepRouteRef = useRef(false)
  const lastCanvasFocusNodeIdRef = useRef<string | null>(null)
  const previousRouteStepIdRef = useRef<string | undefined>(routeStepId)
  const priorRouteStepIdForSyncRef = useRef<string | undefined>(routeStepId)

  const missingRouteStepId = useMemo(() => {
    if (!routeStepId || isNew || !workflowId || !nodesInitialized) {
      return null
    }
    const flowNodeId = resolveFlowNodeIdForStableStep(routeStepId, triggers)
    return reactFlowInstance.getNode(flowNodeId) ? null : routeStepId
  }, [isNew, nodesInitialized, reactFlowInstance, routeStepId, triggers, workflowId])

  const navigateToWorkflowCanvas = useCallback(() => {
    if (!workflowId) {
      return
    }
    detachPromise(
      navigate({
        to: '/workflow-builder/$workflowId',
        params: { workflowId },
        search: (prev: BuilderEditSearch) => prev,
      })
    )
  }, [navigate, workflowId])

  const navigateToStep = useCallback(
    (stableStepId: string) => {
      if (!workflowId) {
        return
      }
      routeSyncRef.current = true
      detachPromise(
        navigate({
          to: '/workflow-builder/$workflowId/steps/$stepId',
          params: { workflowId, stepId: stableStepId },
          search: (prev: BuilderEditSearch) => prev,
        })
      )
      queueMicrotask(() => {
        routeSyncRef.current = false
      })
    },
    [navigate, workflowId]
  )

  const closeStepEditorWithRoute = useCallback(() => {
    if (routeStepId) {
      leavingStepRouteRef.current = true
    }
    onCloseStepEditor()
    if (!workflowId || isNew) {
      return
    }
    const flowNodeId = selectedNode?.id ?? (routeStepId ? resolveFlowNodeIdForStableStep(routeStepId, triggers) : null)
    if (flowNodeId) {
      focusWorkflowCanvasStep(flowNodeId)
    }
    if (routeStepId) {
      navigateToWorkflowCanvas()
    }
  }, [isNew, navigateToWorkflowCanvas, onCloseStepEditor, routeStepId, selectedNode, triggers, workflowId])

  const dismissMissingStep = useCallback(() => {
    navigateToWorkflowCanvas()
  }, [navigateToWorkflowCanvas])

  useEffect(() => {
    if (isNew || !workflowId || !nodesInitialized) {
      return
    }

    if (!routeStepId) {
      const leftStepRouteViaBrowser = previousRouteStepIdRef.current !== undefined
      previousRouteStepIdRef.current = undefined
      if (
        leftStepRouteViaBrowser &&
        isStepEditorOpen &&
        stepEditorMode === 'edit' &&
        !routeSyncRef.current
      ) {
        leavingStepRouteRef.current = true
        dispatch({ type: 'CLOSE_NODE_EDITOR' })
        if (lastCanvasFocusNodeIdRef.current) {
          focusWorkflowCanvasStep(lastCanvasFocusNodeIdRef.current)
        }
      } else if (leavingStepRouteRef.current) {
        leavingStepRouteRef.current = false
      }
      return
    }

    const previousRouteStepIdInUrl = previousRouteStepIdRef.current
    priorRouteStepIdForSyncRef.current = previousRouteStepIdInUrl
    previousRouteStepIdRef.current = routeStepId

    if (leavingStepRouteRef.current) {
      return
    }

    if (addStepPanelOpen) {
      return
    }

    const selectedStableStepId =
      isStepEditorOpen && stepEditorMode === 'edit' && selectedNode
        ? resolveStableStepId(selectedNode.id, triggers)
        : null

    if (
      selectedStableStepId !== null &&
      isUiAheadOfRouteStep(selectedStableStepId, routeStepId, previousRouteStepIdInUrl)
    ) {
      return
    }

    const flowNodeId = resolveFlowNodeIdForStableStep(routeStepId, triggers)
    const node = reactFlowInstance.getNode(flowNodeId)
    if (!node) {
      if (isStepEditorOpen) {
        dispatch({ type: 'CLOSE_NODE_EDITOR' })
      }
      return
    }

    if (stepEditorShowsStableStep(selectedNode, stepEditorMode, routeStepId, triggers)) {
      return
    }

    routeSyncRef.current = true
    const isGeneric = getActivityMetadata(node.data)?.__isGeneric === true
    lastCanvasFocusNodeIdRef.current = flowNodeId
    dispatch({ type: 'NODE_CLICK', payload: { node, isGeneric } })
    queueMicrotask(() => {
      routeSyncRef.current = false
    })
  }, [
    addStepPanelOpen,
    dispatch,
    isNew,
    isStepEditorOpen,
    nodesInitialized,
    reactFlowInstance,
    routeStepId,
    selectedNode,
    stepEditorMode,
    triggers,
    workflowId,
  ])

  useEffect(() => {
    if (isNew || !workflowId || routeSyncRef.current) {
      return
    }

    if (isStepEditorOpen && stepEditorMode === 'edit' && selectedNode) {
      const stableId = resolveStableStepId(selectedNode.id, triggers)
      lastCanvasFocusNodeIdRef.current = selectedNode.id
      if (!routeStepId) {
        if (leavingStepRouteRef.current) {
          return
        }
        navigateToStep(stableId)
        return
      }
      if (routeStepId !== stableId) {
        if (!isUiAheadOfRouteStep(stableId, routeStepId, priorRouteStepIdForSyncRef.current)) {
          return
        }
        navigateToStep(stableId)
      }
      return
    }

    // Add-step flows must not keep a step deep link in the URL.
    if (routeStepId && (addStepPanelOpen || stepEditorMode === 'add')) {
      navigateToWorkflowCanvas()
    }
  }, [
    addStepPanelOpen,
    isNew,
    isStepEditorOpen,
    navigateToStep,
    navigateToWorkflowCanvas,
    routeStepId,
    selectedNode,
    stepEditorMode,
    triggers,
    workflowId,
  ])

  return {
    missingRouteStepId,
    closeStepEditorWithRoute,
    dismissMissingStep,
  }
}
