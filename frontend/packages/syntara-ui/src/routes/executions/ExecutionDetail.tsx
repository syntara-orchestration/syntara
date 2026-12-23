import { TitleSizes } from '@patternfly/react-core'
import '@xyflow/react/dist/style.css'

import { AppRoute } from '../../app/AppRoute'
import { SynPage, SynPageBody } from '../../components/layout/SynPage'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynReactFlowViewportGuard } from '../../components/layout/SynReactFlowViewportGuard'
import { SynPageTitle } from '../../components/SynPageTitle'
import { detachPromise } from '../../utils/detachPromise'
import { useDocLink } from '../../utils/docs/useDocLink'

import { BlockedForkDialog } from './BlockedForkDialog'
import { ExecutionDetailErrorStates } from './components/ExecutionDetailErrorStates'
import { CopyToEditorDialog } from './CopyToEditorDialog'
import { ExecutionDetailContent } from './ExecutionDetailContent'
import { resolveWaitingNodeHighlightId } from './executionDetailHighlight'
import { ExecutionDetailHeaderToolbar, ExecutionDetailTitleRowAddons } from './ExecutionDetailPageHeaderParts'
import { executionDetailHasTitleRowExtras, executionDetailPageHeading } from './executionDetailPageHeaderTitle'
import { ExecutionDetailSidePanel } from './ExecutionDetailSidePanel'
import { useExecutionDetailPageModel, useResetOnExecutionChange } from './hooks/useExecutionDetailPageModel'

function getWorkflowEditorRoute(workflowId: string | undefined): string | undefined {
  if (!workflowId) return undefined
  return AppRoute.WorkflowBuilder.Edit.replace(':workflowId', workflowId)
}

/** Returns true when the page should render a fallback (missing ID, loading, or error) instead of the main content. */
function shouldShowFallbackState(
  executionId: string | undefined,
  query: { isLoading: boolean; error: unknown }
): boolean {
  return !executionId || query.isLoading || !!query.error
}

export default function ExecutionDetail() {
  const executionsDocLink = useDocLink('executions')
  const page = useExecutionDetailPageModel()

  useResetOnExecutionChange(page.executionId)

  if (shouldShowFallbackState(page.executionId, page.executionQuery)) {
    return (
      <ExecutionDetailErrorStates
        executionId={page.executionId}
        isLoading={page.executionQuery.isLoading}
        error={page.executionQuery.error}
        onRetry={page.executionQuery.refetch}
      />
    )
  }

  const { execution, executionId, navigate } = page

  return (
    <SynPage>
      <SynPageTitle segments={[executionDetailPageHeading(execution, executionId), 'Workflow Runs']} />
      <SynReactFlowViewportGuard returnTo={AppRoute.Executions.Root}>
        <SynPageHeader
          title={executionDetailPageHeading(execution, executionId)}
          docLink={executionsDocLink}
          titleProps={{ size: TitleSizes['2xl'] }}
          titleAddons={
            executionDetailHasTitleRowExtras(execution) ? (
              <ExecutionDetailTitleRowAddons execution={execution} />
            ) : undefined
          }
          toolbar={
            <ExecutionDetailHeaderToolbar
              showApprovalActionStrip={Boolean(page.currentApproval ?? page.isApprovalLoading)}
              isApprovalLoading={page.isApprovalLoading}
              isApprovalPanelOpen={page.approval.panelOpen}
              onReviewClick={page.approval.open}
              showFormPromptActionStrip={Boolean(
                page.isFormPromptLoading || page.currentFormPrompt?.status === 'pending'
              )}
              isFormPromptLoading={page.isFormPromptLoading}
              isFormPromptPanelOpen={page.formPromptPanel.panelOpen}
              onRespondClick={page.formPromptPanel.open}
              historyCardOpen={page.historyCardOpen}
              onToggleHistory={page.toggleHistoryCard}
              editorTo={getWorkflowEditorRoute(execution?.workflow_id)}
              onCopyToEditor={() => page.copyToEditorDialog.open(undefined)}
              isCancellable={page.isCancellable}
              executionId={executionId}
              execution={execution}
              onRetryFromFailureClick={page.retryPanel.open}
              isRetryMode={page.retryPanel.isOpen}
            />
          }
        />
        <SynPageBody>
          <ExecutionDetailContent
            key={executionId}
            historyCardOpen={
              page.historyCardOpen &&
              !page.approval.panelOpen &&
              !page.formPromptPanel.panelOpen &&
              !page.retryPanel.isOpen
            }
            approvalPanel={
              page.hasOpenExecutionSidePanel && !page.retryPanel.isOpen ? (
                <ExecutionDetailSidePanel
                  formPromptPanelOpen={page.formPromptPanel.panelOpen}
                  currentFormPrompt={page.currentFormPrompt}
                  formPromptNavigation={page.formPromptNavigation}
                  formPromptIndex={page.formPromptIndex}
                  formPromptCount={page.formPrompts.length}
                  executionId={executionId}
                  activityNameMap={page.activityNameMap}
                  onFormPromptClose={page.formPromptPanel.close}
                  onFormPromptSubmitted={page.formPromptPanel.dismiss}
                  approvalPanelOpen={page.approval.panelOpen}
                  currentApproval={page.currentApproval}
                  approvalMessage={page.approval.approvalMessage}
                  approvalNavigation={page.approvalNavigation}
                  currentApprovalIndex={page.currentIndex}
                  approvalCount={page.approvals.length}
                  onApprovalClose={page.approval.close}
                  onApprovalDecisionSubmitted={page.approval.dismiss}
                  onNavigate={(path) => detachPromise(navigate({ to: path }))}
                />
              ) : undefined
            }
            retryPanelOpen={page.retryPanel.isOpen}
            activityNameMap={page.activityNameMap}
            activityTypeMap={page.activityTypeMap}
            onRetryPanelClose={page.retryPanel.close}
            workflow={page.workflow}
            execution={execution}
            activities={page.activities}
            executionId={executionId}
            executionsQuery={page.executionsQuery}
            navigate={navigate}
            filters={page.executionFilters}
            onFilterChange={page.handleExecutionFilterChange}
            paginationFooterProps={page.executionPaginationFooterProps}
            onNodeClick={page.onCanvasNodeClick}
            selectedStepId={page.selectedNodeId}
            selectedStepName={page.selectedNodeName}
            onStepSelect={page.onActivityRowSelect}
            currentApprovalNodeId={resolveWaitingNodeHighlightId(page.currentFormPrompt, page.currentApproval)}
          />
        </SynPageBody>
      </SynReactFlowViewportGuard>

      <CopyToEditorDialog
        isOpen={page.copyToEditorDialog.isOpen && !page.blockedFork}
        onClose={page.copyToEditorDialog.close}
        onReplace={() => {
          page.copyToEditorDialog.close()
          if (execution?.workflow_id && executionId)
            detachPromise(
              navigate({
                to: '/workflow-builder/$workflowId',
                params: { workflowId: execution.workflow_id },
                search: { fromExecution: executionId },
              })
            )
        }}
        onFork={async () => {
          const id = await page.forkAsNewWorkflow()
          if (!id || !executionId) return
          page.copyToEditorDialog.close()
          detachPromise(
            navigate({
              to: '/workflow-builder/$workflowId',
              params: { workflowId: id },
              search: { linkExecution: executionId },
            })
          )
        }}
        isForkLoading={page.isForkLoading}
      />
      <BlockedForkDialog
        blockedFork={page.blockedFork}
        onConfirm={() =>
          detachPromise(
            page.confirmBlockedFork().then((id) => {
              if (!id || !page.executionId) return
              page.copyToEditorDialog.close()
              detachPromise(
                page.navigate({
                  to: '/workflow-builder/$workflowId',
                  params: { workflowId: id },
                  search: { linkExecution: page.executionId },
                })
              )
            })
          )
        }
        onCancel={page.cancelBlockedFork}
        isLoading={page.isForkLoading}
      />
    </SynPage>
  )
}
