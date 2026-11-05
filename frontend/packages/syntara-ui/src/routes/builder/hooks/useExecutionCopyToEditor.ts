import { useCallback, useEffect, useRef, type Dispatch } from 'react'

import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { BuilderAction } from '../builderReducer'
import { collectCopiedRunActivityIds } from '../utils/executionState/collectCopiedRunActivityIds'
import { parseImportedDefinition } from '../utils/parseImportedDefinition'

export type ExecutionCopyData = {
  executionId: string
  workflowDefinition: Record<string, unknown>
  preserveWorkflow?: boolean
}

type UseExecutionCopyToEditorOptions = {
  executionCopy: ExecutionCopyData | undefined
  isWorkflowInitialized: boolean
  mostRecentExecutionId: string | null
  mostRecentRunPanelOpen: boolean
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  showSuccess: (alert: { title: string; description?: string }) => void
}

export const URL_CLEANUP_DELAY_MS = 2_000

function applyExecutionCopyContent(options: {
  copy: ExecutionCopyData
  workflowAtApply: Parameters<typeof collectCopiedRunActivityIds>[0]
  contentAlreadyReplaced: boolean
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  showSuccess: (alert: { title: string; description?: string }) => void
}): string[] {
  const { copy, workflowAtApply, contentAlreadyReplaced, dispatch, markDirty, showSuccess } = options
  if (copy.preserveWorkflow || contentAlreadyReplaced) {
    return collectCopiedRunActivityIds(workflowAtApply)
  }

  const { workflowDef, edges, nodePositions } = parseImportedDefinition(copy.workflowDefinition)
  useWorkflowStore.getState().replaceWorkflowContent(workflowDef, edges, nodePositions)
  if (typeof workflowDef.name === 'string' && workflowDef.name) {
    dispatch({ type: 'SET_WORKFLOW_NAME', payload: workflowDef.name })
  }
  if (typeof workflowDef.description === 'string' && workflowDef.description) {
    dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: workflowDef.description })
  }
  markDirty()
  showSuccess({
    title: 'Run copied to editor',
    description: 'The run has been loaded into the editor with pinned runtime data.',
  })
  return collectCopiedRunActivityIds(workflowDef)
}

export function useExecutionCopyToEditor({
  executionCopy,
  isWorkflowInitialized,
  mostRecentExecutionId,
  mostRecentRunPanelOpen,
  dispatch,
  markDirty,
  showSuccess,
}: UseExecutionCopyToEditorOptions): () => void | (() => void) {
  const contentReplacedForExecutionRef = useRef<string | null>(null)
  const appliedExecutionIdRef = useRef<string | null>(null)
  const latchedExecutionCopyRef = useRef<ExecutionCopyData | undefined>(undefined)
  const currentWorkflow = useWorkflowStore((s) => s.currentWorkflow)

  useEffect(() => {
    if (executionCopy) {
      latchedExecutionCopyRef.current = executionCopy
    }
  }, [executionCopy])

  useEffect(() => {
    if (executionCopy || mostRecentExecutionId) return
    contentReplacedForExecutionRef.current = null
    appliedExecutionIdRef.current = null
    latchedExecutionCopyRef.current = undefined
  }, [executionCopy, mostRecentExecutionId])

  const applyExecutionCopy = useCallback(() => {
    const copy = executionCopy ?? latchedExecutionCopyRef.current
    if (!copy || !currentWorkflow || !isWorkflowInitialized) return

    const executionAlreadyInReducer = mostRecentExecutionId === copy.executionId
    const panelAlreadyOpen = executionAlreadyInReducer && mostRecentRunPanelOpen
    const scheduleCleanup = () => {
      if (!panelAlreadyOpen || appliedExecutionIdRef.current !== copy.executionId) return
      const timer = window.setTimeout(() => {
        const url = new URL(window.location.href)
        if (!url.searchParams.has('fromExecution') && !url.searchParams.has('linkExecution')) return
        url.searchParams.delete('fromExecution')
        url.searchParams.delete('linkExecution')
        window.history.replaceState({}, '', url.pathname + url.search)
        window.setTimeout(() => {
          latchedExecutionCopyRef.current = undefined
        }, 500)
      }, URL_CLEANUP_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    if (appliedExecutionIdRef.current === copy.executionId && panelAlreadyOpen) {
      return scheduleCleanup()
    }

    const workflowAtApply = useWorkflowStore.getState().currentWorkflow
    if (!workflowAtApply) return

    const contentAlreadyReplaced = contentReplacedForExecutionRef.current === copy.executionId
    if (!copy.preserveWorkflow && !contentAlreadyReplaced) {
      contentReplacedForExecutionRef.current = copy.executionId
    }
    appliedExecutionIdRef.current = copy.executionId
    const copiedRunActivityIds = applyExecutionCopyContent({
      copy,
      workflowAtApply,
      contentAlreadyReplaced,
      dispatch,
      markDirty,
      showSuccess,
    })

    if (panelAlreadyOpen && contentAlreadyReplaced) return scheduleCleanup()

    dispatch({
      type: 'SET_MOST_RECENT_EXECUTION',
      payload: {
        executionId: copy.executionId,
        copiedRunActivityIds,
      },
    })
    return scheduleCleanup()
  }, [
    executionCopy,
    currentWorkflow,
    isWorkflowInitialized,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    dispatch,
    markDirty,
    showSuccess,
  ])

  return applyExecutionCopy
}
