import { useNavigate } from '@tanstack/react-router'
import type { Node, ReactFlowInstance } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type MutableRefObject, type RefObject } from 'react'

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

function getEditSelectedStableStepId(
  isStepEditorOpen: boolean,
  stepEditorMode: 'add' | 'edit' | null,
  selectedNode: Node<NodeType['data']> | null,
  triggers: Array<{ id: string }>
): string | null {
  if (!isStepEditorOpen || stepEditorMode !== 'edit' || !selectedNode) {
    return null
  }
  return resolveStableStepId(selectedNode.id, triggers)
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

function applyCanvasRouteExit(params: {
  previousRouteStepIdRef: MutableRefObject<string | undefined>
  leavingStepRouteRef: MutableRefObject<boolean>
  isStepEditorOpen: boolean
  stepEditorMode: 'add' | 'edit' | null
  routeSyncRef: MutableRefObject<boolean>
  dispatch: Dispatch<BuilderAction>
  lastCanvasFocusNodeIdRef: RefObject<string | null>
}): void {
  const leftStepRouteViaBrowser = params.previousRouteStepIdRef.current !== undefined
  params.previousRouteStepIdRef.current = undefined
  if (
    leftStepRouteViaBrowser &&
    params.isStepEditorOpen &&
    params.stepEditorMode === 'edit' &&
    !params.routeSyncRef.current
  ) {
    params.leavingStepRouteRef.current = true
    params.dispatch({ type: 'CLOSE_NODE_EDITOR' })
    if (params.lastCanvasFocusNodeIdRef.current) {
      focusWorkflowCanvasStep(params.lastCanvasFocusNodeIdRef.current)
    }
    return
  }
  if (params.leavingStepRouteRef.current) {
    params.leavingStepRouteRef.current = false
  }
}

function syncOpenPanelFromRouteStep(params: {
  routeStepId: string
  previousRouteStepIdInUrl: string | undefined
  priorRouteStepIdForSyncRef: MutableRefObject<string | undefined>
  previousRouteStepIdRef: MutableRefObject<string | undefined>
  leavingStepRouteRef: MutableRefObject<boolean>
  addStepPanelOpen: boolean
  selectedStableStepId: string | null
  isStepEditorOpen: boolean
  selectedNode: Node<NodeType['data']> | null
  stepEditorMode: 'add' | 'edit' | null
  triggers: Array<{ id: string }>
  reactFlowInstance: ReactFlowInstance
  routeSyncRef: MutableRefObject<boolean>
  dispatch: Dispatch<BuilderAction>
  lastCanvasFocusNodeIdRef: MutableRefObject<string | null>
}): void {
  params.priorRouteStepIdForSyncRef.current = params.previousRouteStepIdInUrl
  params.previousRouteStepIdRef.current = params.routeStepId

  if (params.leavingStepRouteRef.current || params.addStepPanelOpen) {
    return
  }

  if (
    params.selectedStableStepId !== null &&
    isUiAheadOfRouteStep(params.selectedStableStepId, params.routeStepId, params.previousRouteStepIdInUrl)
  ) {
    return
  }

  const flowNodeId = resolveFlowNodeIdForStableStep(params.routeStepId, params.triggers)
  const node = params.reactFlowInstance.getNode(flowNodeId)
  if (!node) {
    if (params.isStepEditorOpen) {
      params.dispatch({ type: 'CLOSE_NODE_EDITOR' })
    }
    return
  }

  if (stepEditorShowsStableStep(params.selectedNode, params.stepEditorMode, params.routeStepId, params.triggers)) {
    return
  }

  params.routeSyncRef.current = true
  const isGeneric = getActivityMetadata(node.data)?.__isGeneric === true
  params.lastCanvasFocusNodeIdRef.current = flowNodeId
  params.dispatch({ type: 'NODE_CLICK', payload: { node, isGeneric } })
  queueMicrotask(() => {
    params.routeSyncRef.current = false
  })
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

  const prepareToLeaveStepRoute = useCallback(() => {
    if (routeStepId) {
      leavingStepRouteRef.current = true
    }
  }, [routeStepId])

  const closeStepEditorWithRoute = useCallback(() => {
    const flowNodeId = selectedNode?.id ?? (routeStepId ? resolveFlowNodeIdForStableStep(routeStepId, triggers) : null)
    if (flowNodeId) {
      lastCanvasFocusNodeIdRef.current = flowNodeId
    }
    const wasOnStepRoute = Boolean(routeStepId)
    prepareToLeaveStepRoute()
    onCloseStepEditor()
    if (!workflowId || isNew) {
      return
    }
    if (wasOnStepRoute) {
      navigateToWorkflowCanvas()
      return
    }
    if (flowNodeId) {
      requestAnimationFrame(() => {
        focusWorkflowCanvasStep(flowNodeId)
      })
    }
  }, [
    isNew,
    navigateToWorkflowCanvas,
    onCloseStepEditor,
    prepareToLeaveStepRoute,
    routeStepId,
    selectedNode,
    triggers,
    workflowId,
  ])

  useEffect(() => {
    if (routeStepId || !leavingStepRouteRef.current) {
      return
    }
    const nodeId = lastCanvasFocusNodeIdRef.current
    if (!nodeId) {
      leavingStepRouteRef.current = false
      return
    }
    const frame = requestAnimationFrame(() => {
      focusWorkflowCanvasStep(nodeId)
      leavingStepRouteRef.current = false
    })
    return () => cancelAnimationFrame(frame)
  }, [routeStepId])

  useEffect(() => {
    if (isNew || !workflowId || !nodesInitialized) {
      return
    }

    if (!routeStepId) {
      applyCanvasRouteExit({
        previousRouteStepIdRef,
        leavingStepRouteRef,
        isStepEditorOpen,
        stepEditorMode,
        routeSyncRef,
        dispatch,
        lastCanvasFocusNodeIdRef,
      })
      return
    }

    syncOpenPanelFromRouteStep({
      routeStepId,
      previousRouteStepIdInUrl: previousRouteStepIdRef.current,
      priorRouteStepIdForSyncRef,
      previousRouteStepIdRef,
      leavingStepRouteRef,
      addStepPanelOpen,
      selectedStableStepId: getEditSelectedStableStepId(isStepEditorOpen, stepEditorMode, selectedNode, triggers),
      isStepEditorOpen,
      selectedNode,
      stepEditorMode,
      triggers,
      reactFlowInstance,
      routeSyncRef,
      dispatch,
      lastCanvasFocusNodeIdRef,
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
    dismissMissingStep: navigateToWorkflowCanvas,
    prepareToLeaveStepRoute,
  }
}
