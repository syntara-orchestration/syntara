import { Button, FlexItem } from '@patternfly/react-core'
import type { ExecutionsAPI } from '@syntara/contracts'
import type { ReactNode } from 'react'

import { executionsClient } from '../../client'
import { ApprovalPendingBadge } from '../../components/labels/ApprovalPendingBadge'
import { SynLabel } from '../../components/labels/SynLabel'
import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'
import { StatusLabel } from '../builder/ExecutionStatus'
import { RunHistoryToggleButton } from '../builder/RunHistoryToggleButton'

import { ApprovalActionButtons } from './ApprovalActionButtons'
import { CancelExecutionButton } from './CancelExecutionButton'
import { isExecutionRetryable } from './executionRetryable'
import { FormPromptActionButtons } from './FormPromptActionButtons'
import { RetryExecutionButton } from './RetryExecutionButton'
import { isRetryFromFailureEligible } from './retryFromFailure'
import { RetryFromFailureButton } from './RetryFromFailureButton'

type Execution = ExecutionsAPI.components['schemas']['ExecutionRead']

/** Matches the truncation length used for the same label in `historyRowModel`. */
const TRUNCATED_ID_LENGTH = 8

function BackToEditorLink({
  editorTo,
  showApprovalActionStrip,
  showFormPromptActionStrip,
}: Readonly<{
  editorTo: string | undefined
  showApprovalActionStrip: boolean
  showFormPromptActionStrip: boolean
}>) {
  if (!editorTo) return null
  return (
    <SynLink to={editorTo} variant={showApprovalActionStrip || showFormPromptActionStrip ? 'secondary' : 'primary'}>
      Back to editor
    </SynLink>
  )
}

export function ExecutionDetailTitleRowAddons({ execution }: Readonly<{ execution: Execution | undefined }>) {
  if (!execution?.status && !execution?.created_at) {
    return null
  }
  return (
    <>
      {execution.status ? (
        <FlexItem data-testid="execution-status-badge">
          <StatusLabel status={execution.status} />
        </FlexItem>
      ) : null}
      {execution.approval_pending ? (
        <FlexItem data-testid="approval-status-badge">
          <ApprovalPendingBadge approvalPending={execution.approval_pending} />
        </FlexItem>
      ) : null}
      {execution.retried_from_execution_id ? (
        <FlexItem data-testid="retried-from-badge">
          <SynLabel isCompact={false}>
            <SynLink to={`/executions/${execution.retried_from_execution_id}?history=closed`}>
              {`Retried from: ${execution.retried_from_execution_id.slice(0, TRUNCATED_ID_LENGTH)}`}
            </SynLink>
          </SynLabel>
        </FlexItem>
      ) : null}
      {execution.created_at ? (
        <FlexItem>
          <SynLabel isCompact={false}>
            Viewing run: <ExecutionTimestamp dateString={execution.created_at} />
          </SynLabel>
        </FlexItem>
      ) : null}
    </>
  )
}

/**
 * "View parent run" link for a sub-workflow execution. Rendered as secondary context
 * directly beneath the title (via SynPageHeader `titleSubRow`) so the parent relationship
 * reads as context for this run and stays grouped with its title. Resolves the parent
 * workflow name from its execution id so the return link matches the forward link, and
 * renders nothing for a top-level execution.
 */
export function ExecutionDetailParentRunLink({ execution }: Readonly<{ execution: Execution | undefined }>) {
  const parentExecutionId =
    typeof execution?.execution_metadata?.parent_execution_id === 'string'
      ? execution.execution_metadata.parent_execution_id
      : undefined
  const parentQuery = executionsClient.useQuery(
    'get',
    '/executions/{execution_id}',
    { params: { path: { execution_id: parentExecutionId ?? '' } } },
    { enabled: Boolean(parentExecutionId) }
  )
  const parentName = parentQuery.data?.workflow_name ?? null

  if (!parentExecutionId) {
    return null
  }
  return (
    <div data-testid="view-parent-run">
      <SynLink to={`/executions/${parentExecutionId}`}>View parent run{parentName ? `: ${parentName}` : ''}</SynLink>
    </div>
  )
}

export type ExecutionDetailHeaderToolbarProps = Readonly<{
  showApprovalActionStrip: boolean
  isApprovalLoading: boolean
  isApprovalPanelOpen?: boolean
  onReviewClick: () => void
  showFormPromptActionStrip: boolean
  isFormPromptLoading: boolean
  isFormPromptPanelOpen?: boolean
  onRespondClick: () => void
  historyCardOpen: boolean
  onToggleHistory: () => void
  editorTo?: string
  onCopyToEditor: () => void
  isCancellable: boolean
  executionId: string
  execution: Execution | undefined
  onRetryFromFailureClick?: (trigger: HTMLElement) => void
  isRetryMode?: boolean
}>

export function ExecutionDetailHeaderToolbar({
  showApprovalActionStrip,
  isApprovalLoading,
  isApprovalPanelOpen,
  onReviewClick,
  showFormPromptActionStrip,
  isFormPromptLoading,
  isFormPromptPanelOpen,
  onRespondClick,
  historyCardOpen,
  onToggleHistory,
  editorTo,
  onCopyToEditor,
  isCancellable,
  executionId,
  execution,
  onRetryFromFailureClick,
  isRetryMode = false,
}: ExecutionDetailHeaderToolbarProps) {
  const isRetryable = isExecutionRetryable(execution?.status, execution?.mode)
  const showRetryFromFailure = isRetryFromFailureEligible(execution?.status, execution?.mode)
  let retryAction: ReactNode = null

  if (execution && isRetryable && showRetryFromFailure) {
    retryAction = (
      <RetryExecutionButton
        executionId={executionId}
        workflowId={execution.workflow_id}
        workflowVersionId={execution.workflow_version_id}
        projectId={execution.project_id}
        retryFromFailure={{ projectId: execution.project_id, onClick: onRetryFromFailureClick }}
      />
    )
  } else if (execution && isRetryable) {
    retryAction = (
      <RetryExecutionButton
        executionId={executionId}
        workflowId={execution.workflow_id}
        workflowVersionId={execution.workflow_version_id}
        projectId={execution.project_id}
      />
    )
  } else if (execution && showRetryFromFailure) {
    retryAction = <RetryFromFailureButton projectId={execution.project_id} onClick={onRetryFromFailureClick} />
  }

  return (
    <>
      {showFormPromptActionStrip && (
        <FormPromptActionButtons
          isLoading={isFormPromptLoading}
          isDisabled={isFormPromptPanelOpen}
          onRespondClick={onRespondClick}
        />
      )}
      {showApprovalActionStrip && (
        <ApprovalActionButtons
          isLoading={isApprovalLoading}
          isDisabled={isApprovalPanelOpen}
          onReviewClick={onReviewClick}
        />
      )}
      {isCancellable && execution && (
        <CancelExecutionButton executionId={executionId} projectId={execution.project_id} />
      )}
      {!isRetryMode && retryAction}
      <Button variant="secondary" onClick={onCopyToEditor}>
        Copy to editor
      </Button>
      <BackToEditorLink
        editorTo={editorTo}
        showApprovalActionStrip={showApprovalActionStrip}
        showFormPromptActionStrip={showFormPromptActionStrip}
      />
      <RunHistoryToggleButton onClick={onToggleHistory} isActive={historyCardOpen} />
    </>
  )
}
