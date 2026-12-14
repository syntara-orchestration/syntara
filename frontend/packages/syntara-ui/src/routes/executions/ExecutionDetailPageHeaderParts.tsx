import { Button, FlexItem } from '@patternfly/react-core'
import type { ExecutionsAPI } from '@syntara/contracts'
import type { ReactNode } from 'react'

import { InputPendingBadge } from '../../components/labels/InputPendingBadge'
import { SynLabel } from '../../components/labels/SynLabel'
import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'
import { StatusLabel } from '../builder/ExecutionStatus'
import { isStatusLabelRedundant } from '../builder/executionStatusConstants'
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
      {execution.status && !isStatusLabelRedundant(execution.status, execution.input_pending) ? (
        <FlexItem data-testid="execution-status-badge">
          <StatusLabel status={execution.status} />
        </FlexItem>
      ) : null}
      {execution.input_pending ? (
        <FlexItem data-testid="input-pending-badge">
          <InputPendingBadge inputPending={execution.input_pending} />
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
