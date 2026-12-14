import type { NavigateFn } from '@tanstack/react-router'
import type React from 'react'
import { useCallback } from 'react'

import { FlowNodeType } from '../../../constants/nodeTypes'
import { detachPromise } from '../../../utils/detachPromise'
import type { WorkflowDefShape } from '../../builder/useActivityNameMap'
import { useExecutionStore } from '../../workflows/stores/useExecutionStore'
import { isFormPromptActivityWaiting } from '../formPrompt/formPromptActivityState'
import { resolveCanvasNodeType } from '../formPrompt/resolveCanvasNodeType'

import type { useExecutionApprovalPanel } from './useExecutionApprovalPanel'
import { isWaitingApprovalNode } from './useExecutionApprovals'
import type { useExecutionFormPromptPanel } from './useExecutionFormPromptPanel'
import { isFormPromptNode, isWaitingFormPromptNode } from './useExecutionFormPrompts'
import type { useExecutionStepClick } from './useExecutionStepClick'
import type { useRetryFromFailurePanel } from './useRetryFromFailurePanel'

type NodeClick = ReturnType<typeof useExecutionStepClick>
type ApprovalPanel = ReturnType<typeof useExecutionApprovalPanel>
type FormPromptPanel = ReturnType<typeof useExecutionFormPromptPanel>
type RetryPanel = ReturnType<typeof useRetryFromFailurePanel>

export function useExecutionDetailInteractions({
  executionId,
  historyCardOpen,
  navigate,
  nodeClick,
  approval,
  formPromptPanel,
  retryPanel,
  workflowDefinition,
}: Readonly<{
  executionId: string
  historyCardOpen: boolean
  navigate: NavigateFn
  nodeClick: NodeClick
  approval: ApprovalPanel
  formPromptPanel: FormPromptPanel
  retryPanel: RetryPanel
  workflowDefinition?: WorkflowDefShape
}>) {
  const { handleNodeClick, selectNode, handleActivityRowClick } = nodeClick

  const onCanvasNodeClick = useCallback(
    (event: React.MouseEvent, node: Parameters<typeof handleNodeClick>[1]) => {
      handleNodeClick(event, node)
      if (isWaitingFormPromptNode(node)) {
        formPromptPanel.open()
        approval.close()
        retryPanel.closeWithoutFocus()
      } else if (isFormPromptNode(node)) {
        formPromptPanel.close()
      } else if (isWaitingApprovalNode(node)) {
        approval.open()
        formPromptPanel.close()
        retryPanel.closeWithoutFocus()
      }
    },
    [handleNodeClick, formPromptPanel, approval, retryPanel]
  )

  const onActivityRowSelect = useCallback(
    (nodeId: string, nodeName: string, activityKey?: string) => {
      selectNode(nodeId, nodeName)
      const lookupKey = activityKey ?? nodeId
      if (resolveCanvasNodeType(lookupKey, workflowDefinition) === FlowNodeType.FORM_PROMPT) {
        const activityStates = useExecutionStore.getState().activityStates
        if (isFormPromptActivityWaiting(lookupKey, activityStates)) {
          handleActivityRowClick(lookupKey)
          formPromptPanel.open()
          approval.close()
          retryPanel.closeWithoutFocus()
        } else {
          formPromptPanel.close()
        }
        return
      }
      formPromptPanel.close()
    },
    [formPromptPanel, selectNode, handleActivityRowClick, workflowDefinition, approval, retryPanel]
  )

  const toggleHistoryCard = useCallback(() => {
    const willOpen = !historyCardOpen
    if (willOpen) {
      approval.close()
      formPromptPanel.close()
      retryPanel.closeWithoutFocus()
    }
    detachPromise(
      navigate({
        to: '/executions/$executionId',
        params: { executionId },
        search: (prev: Record<string, unknown>) => ({ ...prev, history: willOpen ? 'open' : 'closed' }),
      })
    )
  }, [approval, executionId, formPromptPanel, historyCardOpen, navigate, retryPanel])

  return { onCanvasNodeClick, onActivityRowSelect, toggleHistoryCard }
}
