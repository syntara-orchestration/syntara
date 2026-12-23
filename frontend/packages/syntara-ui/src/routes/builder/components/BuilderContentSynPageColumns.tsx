import { Flex, FlexItem } from '@patternfly/react-core'
import type { Approval, ExecutionsAPI, FormDefinition, WorkflowAPI } from '@syntara/contracts'
import type { Node } from '@xyflow/react'
import type { ComponentProps, Dispatch, ReactNode } from 'react'

import type { PaginationFooterProps } from '../../../components/table/PaginationFooter'
import type { FilterConfig } from '../../../types/filters'
import { detachPromise } from '../../../utils/detachPromise'
import { ApprovalSidePanel } from '../../executions/ApprovalSidePanel'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import styles from '../BuilderContent.module.css'
import { isBuilderQolCanvasCompanionPanelsOpen } from '../builderQolCanvasCompanionPanels'
import { BuilderQolFloatingToolbar } from '../BuilderQolFloatingToolbar'
import type { BuilderAction, ValidationError } from '../builderReducer'
import type { BuilderWorkflowPageHeaderProps } from '../BuilderWorkflowPageHeader'
import type { useBuilderVersionPanel } from '../hooks/useBuilderVersionPanel'
import { StepEditorAutoSubmitContext, useStepEditorAutoSubmitRef } from '../hooks/useStepEditorAutoSubmit'
import type { BuilderFlowProps } from '../types'
import type { BuilderPermissions } from '../useBuilderPermissions'

import type { BuilderStepEditorState } from './builderContentSynPageTypes'
import { BuilderSidePanels } from './BuilderSidePanels'
import { StepEditorOverlay } from './StepEditorOverlay'
import { VersionHistorySidePanel } from './VersionHistorySidePanel'

type WorkflowWithVersion = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']
type Execution = ExecutionsAPI.components['schemas']['ExecutionRead']

export type BuilderContentSynPageColumnsProps = Readonly<{
  isWorkflowBuilderQolEnabled: boolean
  builderPageHeaderProps: BuilderWorkflowPageHeaderProps
  openPublishDialog: () => void
  builderPermissions: BuilderPermissions
  versionPanel: ReturnType<typeof useBuilderVersionPanel>
  isStepEditorOpen: boolean
  canvasStack: ReactNode
  isAddStepPanelOpen: boolean
  sourceNodeId: string | null
  replacementNodeId: string | null
  hasNoWorkflowSteps: boolean
  dispatch: Dispatch<BuilderAction>
  historyCardOpen: boolean
  isNew: boolean
  executions: Execution[]
  handleExecutionNavigate: (id: string) => void
  executionFilters: FilterConfig[]
  handleExecutionFilterChange: (filters: FilterConfig[]) => void
  executionPaginationFooterProps: PaginationFooterProps
  detailsOpen: boolean
  workflow: WorkflowWithVersion | undefined
  workflowName: string
  workflowDescription: string
  markDirty: () => void
  approvalViewOpen: boolean
  pendingApproval: Approval | null
  approvalMessage: string | undefined
  handleApprovalClose: () => void
  handleApprovalDismiss: () => void
  setLocation: (path: string) => void
  stepEditorState: BuilderStepEditorState
  selectedNode: Node<NodeType['data']> | null
  mostRecentExecutionId: string | null
  workflowId: BuilderFlowProps['workflowId']
  handleConnectFromPanel: ComponentProps<typeof StepEditorOverlay>['onConnect']
  handleCloseStepEditor: () => void
  handleNavigateToStep: (stepId: string) => void
  handleAddStepFromPanel: ComponentProps<typeof StepEditorOverlay>['onAddStep']
  builderProjectId: string | undefined
  workflowMetadata: ComponentProps<typeof StepEditorOverlay>['workflowMetadata']
  handleRunStep: (nodeId: string) => Promise<void>
  validationErrors?: ValidationError[]
  onFormDefinitionCommitted?: (nodeId: string, formDefinition: FormDefinition) => void
  autoSubmitRef: ReturnType<typeof useStepEditorAutoSubmitRef>
}>

export function BuilderContentSynPageColumns({
  isWorkflowBuilderQolEnabled,
  builderPageHeaderProps,
  openPublishDialog,
  builderPermissions,
  versionPanel,
  isStepEditorOpen,
  canvasStack,
  isAddStepPanelOpen,
  sourceNodeId,
  replacementNodeId,
  hasNoWorkflowSteps,
  dispatch,
  historyCardOpen,
  isNew,
  executions,
  handleExecutionNavigate,
  executionFilters,
  handleExecutionFilterChange,
  executionPaginationFooterProps,
  detailsOpen,
  workflow,
  workflowName,
  workflowDescription,
  markDirty,
  approvalViewOpen,
  pendingApproval,
  approvalMessage,
  handleApprovalClose,
  handleApprovalDismiss,
  setLocation,
  stepEditorState,
  selectedNode,
  mostRecentExecutionId,
  workflowId,
  handleConnectFromPanel,
  handleCloseStepEditor,
  handleNavigateToStep,
  handleAddStepFromPanel,
  builderProjectId,
  workflowMetadata,
  handleRunStep,
  validationErrors,
  onFormDefinitionCommitted,
  autoSubmitRef,
}: BuilderContentSynPageColumnsProps) {
  const { stepEditorMode, stepEditorStepTypeId, stepEditorStepSubtypeId } = stepEditorState

  const companionPanelsOpen = isBuilderQolCanvasCompanionPanelsOpen({
    isStepEditorOpen,
    isAddStepPanelOpen,
    canEdit: builderPermissions.canEdit,
    historyCardOpen,
    isNew,
    detailsOpen,
    versionHistoryOpen: versionPanel.versionSidePanel.show,
  })

  return (
    <Flex
      alignItems={{ default: 'alignItemsStretch' }}
      flexWrap={{ default: 'nowrap' }}
      gap={isWorkflowBuilderQolEnabled ? { default: 'gapSm' } : undefined}
      className={isWorkflowBuilderQolEnabled ? `${styles.canvasFlex} ${styles.qolCanvasFlex}` : styles.canvasFlex}
    >
      <FlexItem
        className={styles.canvasFlexItem}
        style={{ pointerEvents: isStepEditorOpen && !versionPanel.isViewingVersion ? 'none' : 'auto' }}
      >
        {isWorkflowBuilderQolEnabled && !versionPanel.isViewingVersion && !builderPageHeaderProps.isLiveRunActive ? (
          <div className={styles.qolCanvasHost}>
            <BuilderQolFloatingToolbar
              {...builderPageHeaderProps}
              onPublishClick={openPublishDialog}
              isCoveredByStepEditor={isStepEditorOpen}
              companionPanelsOpen={companionPanelsOpen}
            />
            {canvasStack}
          </div>
        ) : (
          canvasStack
        )}
      </FlexItem>
      <BuilderSidePanels
        isAddStepPanelOpen={isAddStepPanelOpen}
        isStepEditorOpen={isStepEditorOpen}
        canEdit={builderPermissions.canEdit}
        sourceNodeId={sourceNodeId}
        replacementNodeId={replacementNodeId}
        hasNoWorkflowSteps={hasNoWorkflowSteps}
        dispatch={dispatch}
        historyCardOpen={historyCardOpen}
        isNew={isNew}
        executions={executions}
        onExecutionNavigate={handleExecutionNavigate}
        executionFilters={executionFilters}
        onFilterChange={handleExecutionFilterChange}
        executionPaginationFooterProps={executionPaginationFooterProps}
        detailsOpen={detailsOpen}
        workflow={workflow}
        workflowName={workflowName}
        workflowDescription={workflowDescription}
        markDirty={markDirty}
      />

      {!isStepEditorOpen && approvalViewOpen && pendingApproval && (
        <FlexItem className={styles.approvalPanelSlot}>
          <ApprovalSidePanel
            approval={pendingApproval}
            message={approvalMessage}
            onClose={handleApprovalClose}
            onDecisionSubmitted={handleApprovalDismiss}
            onNavigate={setLocation}
          />
        </FlexItem>
      )}

      <VersionHistorySidePanel
        sidePanel={versionPanel.versionSidePanel}
        isStepEditorOpen={isStepEditorOpen}
        editPermission={{
          canEdit: builderPermissions.canEdit,
          tooltip: builderPermissions.tooltips.edit,
        }}
      />

      <StepEditorAutoSubmitContext.Provider value={autoSubmitRef}>
        <StepEditorOverlay
          isOpen={isStepEditorOpen}
          mode={stepEditorMode}
          selectedNode={selectedNode}
          stepTypeId={stepEditorStepTypeId}
          stepSubtypeId={stepEditorStepSubtypeId}
          sourceNodeId={sourceNodeId}
          replacementNodeId={replacementNodeId}
          executionId={mostRecentExecutionId}
          workflowId={workflowId}
          onConnect={handleConnectFromPanel}
          onClose={handleCloseStepEditor}
          onNavigateToStep={handleNavigateToStep}
          onAddStep={handleAddStepFromPanel}
          projectId={builderProjectId}
          workflowMetadata={workflowMetadata}
          onRunStep={selectedNode ? () => detachPromise(handleRunStep(selectedNode.id)) : undefined}
          validationErrors={validationErrors}
          onFormDefinitionCommitted={onFormDefinitionCommitted}
          canEdit={builderPermissions.canEdit}
        />
      </StepEditorAutoSubmitContext.Provider>
    </Flex>
  )
}
