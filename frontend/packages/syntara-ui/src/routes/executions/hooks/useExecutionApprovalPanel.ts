import type { Approval } from '@syntara/contracts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useAlerts } from '../../../providers/alerts/AlertContext'
import { getApprovalLoadErrorAlert } from '../../approvals/approvalLoadErrors'
import {
  canvasNodeIdFromApprovalNodeId,
  findApprovalForCanvasNode,
  findNodeByApprovalNodeId,
} from '../../approvals/approvalNodeId'
import { getApprovalPromptFromNode, getApprovalPromptFromRecord } from '../../approvals/approvalPrompt'
import { ACTIVITY_STATUS, isTerminalState } from '../../builder/utils/executionState/executionHelpers'
import { latestActivityStateForCanvasNode } from '../../workflows/execution/utils/activityState'
import { useExecutionStore } from '../../workflows/stores/useExecutionStore'

import { useAutoApprovalDetection } from './useAutoApprovalDetection'
import type { useExecutionStepClick } from './useExecutionStepClick'
import { useFetchApprovalForUrlParam } from './useFetchApprovalForUrlParam'

type StepClickResult = ReturnType<typeof useExecutionStepClick>

function isRunHistoryOpen(searchParams: string): boolean {
  return new URLSearchParams(searchParams).get('history') === 'open'
}

export type WorkflowDefinitionLike = {
  nodes?: Array<Record<string, unknown>>
  workflow?: { activities?: Array<Record<string, unknown>> }
}

/**
 * Manages approval side panel UI state and integrations (Layer 4: UI).
 *
 * Responsibilities:
 * - Panel open/close state
 * - URL-based deep linking (`?approval=abc-123`)
 * - WebSocket-based auto-detection of new approvals
 * - Extracting approval message/prompt from the approval record, with a
 *   workflow-definition fallback for older rows that have no persisted prompt
 *
 * Part of the approval hooks architecture. See `useExecutionStepClick.ts` for the full layering explanation.
 */
export function useExecutionApprovalPanel(
  executionId: string | undefined,
  searchParams: string,
  stepClick: StepClickResult,
  workflowDefinition: WorkflowDefinitionLike | undefined
) {
  const { clearApprovals, setApprovalsAndIndex, fetchApprovals, currentApproval, approvals } = stepClick
  const [panelOpen, setPanelOpen] = useState(false)
  const prevApprovalsLengthRef = useRef(0)
  const searchParamsRef = useRef(searchParams)
  const { showError } = useAlerts()

  useEffect(() => {
    searchParamsRef.current = searchParams
  }, [searchParams])

  const approvalIdFromUrl = useMemo(() => {
    return new URLSearchParams(searchParams).get('approval')
  }, [searchParams])

  const {
    approval: urlApproval,
    error: urlApprovalError,
    isPending: urlApprovalPending,
  } = useFetchApprovalForUrlParam(searchParams)
  const [handledApprovalId, setHandledApprovalId] = useState<string | null>(null)
  const lastUrlApprovalErrorKeyRef = useRef<string | null>(null)

  useEffect(() => {
    lastUrlApprovalErrorKeyRef.current = null
  }, [approvalIdFromUrl])

  useEffect(() => {
    if (!approvalIdFromUrl || urlApprovalPending || !urlApprovalError) {
      return
    }
    const alert = getApprovalLoadErrorAlert(urlApprovalError)
    const key = `${approvalIdFromUrl}::${alert.description}`
    if (lastUrlApprovalErrorKeyRef.current === key) {
      return
    }
    lastUrlApprovalErrorKeyRef.current = key
    showError(alert)
  }, [approvalIdFromUrl, urlApprovalError, urlApprovalPending, showError])

  if (!approvalIdFromUrl && handledApprovalId !== null) {
    setHandledApprovalId(null)
  } else if (urlApproval?.id && urlApproval.id !== handledApprovalId) {
    setHandledApprovalId(urlApproval.id)
    // Fetch all approvals and find the index of the URL approval
    fetchApprovals()
      .then((fetchedApprovals) => {
        const index = fetchedApprovals.findIndex((a) => a.id === urlApproval.id)
        if (index >= 0) {
          setApprovalsAndIndex(fetchedApprovals, index)
        } else {
          // URL approval not found, default to first
          setApprovalsAndIndex(fetchedApprovals, 0)
        }
        setPanelOpen(true)
      })
      .catch((error: unknown) => {
        showError(getApprovalLoadErrorAlert(error))
      })
  }

  const open = useCallback(() => {
    setPanelOpen(true)
  }, [])

  const close = useCallback(() => {
    setPanelOpen(false)
  }, [])

  const dismissInFlightRef = useRef(false)
  const dismiss = useCallback(() => {
    if (dismissInFlightRef.current) return
    dismissInFlightRef.current = true

    fetchApprovals()
      .then((fetchedApprovals) => {
        if (fetchedApprovals.length > 0) {
          setApprovalsAndIndex(fetchedApprovals, 0)
        } else {
          setPanelOpen(false)
          clearApprovals()
        }
      })
      .catch(() => {
        setPanelOpen(false)
        clearApprovals()
      })
      .finally(() => {
        dismissInFlightRef.current = false
      })
  }, [fetchApprovals, setApprovalsAndIndex, clearApprovals])

  const handleDetected = useCallback(
    (detected: Approval) => {
      // When auto-detection finds an approval, fetch all and set to that one
      fetchApprovals()
        .then((fetchedApprovals) => {
          const index = fetchedApprovals.findIndex((a) => a.id === detected.id)
          if (index >= 0) {
            setApprovalsAndIndex(fetchedApprovals, index)
          } else {
            setApprovalsAndIndex(fetchedApprovals, 0)
          }
          // Run history and approval panel are mutually exclusive; do not re-open the panel
          // while the user has run history expanded (see ExecutionDetail toggleHistoryCard).
          if (!isRunHistoryOpen(searchParamsRef.current)) {
            setPanelOpen(true)
          }
        })
        .catch((error: unknown) => {
          showError(getApprovalLoadErrorAlert(error))
        })
    },
    [fetchApprovals, setApprovalsAndIndex, showError]
  )

  useAutoApprovalDetection({
    executionId,
    fetchForStep: async (nodeId: string) => {
      const fetchedApprovals = await fetchApprovals()
      return findApprovalForCanvasNode(fetchedApprovals, nodeId) ?? null
    },
    onApprovalDetected: handleDetected,
  })

  // Auto-close panel when all approvals are resolved externally (e.g., via WebSocket)
  // Use useEffect to avoid React Compiler errors about accessing refs during render
  useEffect(() => {
    const prevLength = prevApprovalsLengthRef.current
    const currentLength = approvals.length

    // Only close if we transitioned from having approvals to having none
    if (panelOpen && prevLength > 0 && currentLength === 0) {
      // Schedule state update to avoid cascading renders
      const timer = setTimeout(() => {
        setPanelOpen(false)
        clearApprovals()
      }, 0)
      prevApprovalsLengthRef.current = currentLength
      return () => clearTimeout(timer)
    }

    // Track length changes
    prevApprovalsLengthRef.current = currentLength
  }, [panelOpen, approvals.length, clearApprovals])

  // Auto-dismiss when the current approval's activity leaves "waiting" status
  // (e.g., timed out / failed / cancelled via WebSocket update)
  useEffect(() => {
    if (!panelOpen || !currentApproval) return

    const canvasId = canvasNodeIdFromApprovalNodeId(currentApproval.approval_node_id)

    const unsubscribe = useExecutionStore.subscribe(() => {
      const activityState = latestActivityStateForCanvasNode(useExecutionStore.getState().activityStates, canvasId)
      const status = activityState?.status
      if (status && status !== ACTIVITY_STATUS.WAITING && isTerminalState(status)) {
        dismiss()
      }
    })

    return unsubscribe
  }, [panelOpen, currentApproval, dismiss])

  const approvalMessage = useMemo(() => {
    if (!currentApproval) return undefined
    const fromRecord = getApprovalPromptFromRecord(currentApproval)
    if (fromRecord) return fromRecord
    if (!workflowDefinition) return undefined
    const nodes = workflowDefinition.nodes ?? workflowDefinition.workflow?.activities ?? []
    const node = findNodeByApprovalNodeId(nodes, currentApproval.approval_node_id)
    return getApprovalPromptFromNode(node)
  }, [currentApproval, workflowDefinition])

  return { panelOpen, approvalMessage, open, close, dismiss }
}
