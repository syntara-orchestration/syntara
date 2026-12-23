import type { WorkflowAPI } from '@syntara/contracts'
import type { ComponentProps } from 'react'

import { SynPanel } from '../../../components/layout/SynPanel'
import { SynPanelStack, SynPanelStackItem } from '../../../components/layout/SynPanelStack'
import type { RunDetailsPanelExpandControl } from '../../executions/RunDetailsPanelExpandButton'
import styles from '../BuilderContent.module.css'
import { BuilderFlow } from '../BuilderFlow'
import type { UseBuilderVersionPanelReturn } from '../hooks/useBuilderVersionPanel'
import type { BuilderFlowProps } from '../types'
import type { BuilderPermissions } from '../useBuilderPermissions'
import { VersionInfoCard } from '../VersionInfoCard'

import type { BuilderCanvasState } from './builderContentSynPageTypes'
import { ExecutionDetailsPanelWrapper } from './ExecutionDetailsPanelWrapper'

type WorkflowWithVersion = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']

export type BuilderContentCanvasStackProps = Readonly<{
  versionPanel: UseBuilderVersionPanelReturn
  workflowId: BuilderFlowProps['workflowId']
  builderPermissions: BuilderPermissions
  isAddStepPanelOpen: boolean
  selectedNode: { id: string } | null
  sourceNodeId: string | null
  sourceHandle: string | null | undefined
  edgeIdToReplace: string | null
  canvasExecutionStatus: BuilderFlowProps['executionStatus']
  copiedRunActivityIds: BuilderFlowProps['copiedRunActivityIds']
  isStepEditorOpen: boolean
  confirmDialogOpen: boolean
  canvasState: BuilderCanvasState
  wrappedHandleNodeClick: ComponentProps<typeof BuilderFlow>['onNodeClick']
  handleAddNodeFromEdge: ComponentProps<typeof BuilderFlow>['onAddNodeFromEdge']
  handleNodesDeleted: ComponentProps<typeof BuilderFlow>['onNodesDeleted']
  handleClearDesiredPosition: () => void
  showMostRecentRunPanelInEditor: boolean
  isMostRecentRunPanelExpanded: boolean
  mostRecentExecutionId: string | null
  workflow: WorkflowWithVersion | undefined
  mostRecentSelectedNodeId: string | null
  mostRecentSelectedNodeName: string | null
  handleMostRecentNodeSelect: (nodeId: string, nodeName: string) => void
  mostRecentPanelHeight: number
  handleMostRecentResize: (height: number) => void
  isTerminalStatus: boolean
  handleCloseMostRecentRunPanel: () => void
  mostRecentPanelExpandControl: RunDetailsPanelExpandControl | undefined
}>

export function BuilderContentCanvasStack({
  versionPanel,
  workflowId,
  builderPermissions,
  isAddStepPanelOpen,
  selectedNode,
  sourceNodeId,
  sourceHandle,
  edgeIdToReplace,
  canvasExecutionStatus,
  copiedRunActivityIds,
  isStepEditorOpen,
  confirmDialogOpen,
  canvasState,
  wrappedHandleNodeClick,
  handleAddNodeFromEdge,
  handleNodesDeleted,
  handleClearDesiredPosition,
  showMostRecentRunPanelInEditor,
  isMostRecentRunPanelExpanded,
  mostRecentExecutionId,
  workflow,
  mostRecentSelectedNodeId,
  mostRecentSelectedNodeName,
  handleMostRecentNodeSelect,
  mostRecentPanelHeight,
  handleMostRecentResize,
  isTerminalStatus,
  handleCloseMostRecentRunPanel,
  mostRecentPanelExpandControl,
}: BuilderContentCanvasStackProps) {
  return (
    <SynPanelStack>
      {!(showMostRecentRunPanelInEditor && isMostRecentRunPanelExpanded) && (
        <SynPanelStackItem isFilled>
          <SynPanel hasNoPadding isFullHeight className={styles.canvasPanel}>
            <VersionInfoCard
              title={versionPanel.viewedVersionName}
              date={versionPanel.viewedVersionDate}
              description={versionPanel.viewedVersionDescription}
              publishedAt={versionPanel.viewedVersionPublishedAt}
              unpublishedAt={versionPanel.viewedVersionUnpublishedAt}
            />
            <BuilderFlow
              workflowId={workflowId}
              readOnly={versionPanel.isViewingVersion}
              canEdit={builderPermissions.canEdit}
              panelOpen={isAddStepPanelOpen || !!selectedNode}
              activeEdgeButtonNodeId={isAddStepPanelOpen ? sourceNodeId : null}
              activeEdgeButtonHandle={isAddStepPanelOpen ? sourceHandle : null}
              activeEdgeId={isAddStepPanelOpen ? edgeIdToReplace : null}
              executionStatus={canvasExecutionStatus}
              copiedRunActivityIds={copiedRunActivityIds}
              disableDeleteKey={isStepEditorOpen}
              disableSpacePanning={isStepEditorOpen || confirmDialogOpen}
              onNodeClick={wrappedHandleNodeClick}
              onAddNodeFromEdge={handleAddNodeFromEdge}
              onNodesDeleted={handleNodesDeleted}
              newNodeDesiredPosition={canvasState.newNodeDesiredPosition}
              onClearDesiredPosition={handleClearDesiredPosition}
              validationErrors={canvasState.validationErrors}
            />
          </SynPanel>
        </SynPanelStackItem>
      )}
      {showMostRecentRunPanelInEditor && mostRecentExecutionId && (
        <ExecutionDetailsPanelWrapper
          executionId={mostRecentExecutionId}
          workflowDefinition={workflow?.version?.workflow_definition}
          selectedNodeId={mostRecentSelectedNodeId}
          selectedNodeName={mostRecentSelectedNodeName}
          onNodeSelect={handleMostRecentNodeSelect}
          panelHeight={mostRecentPanelHeight}
          onResize={handleMostRecentResize}
          isTerminalStatus={isTerminalStatus}
          onClosePanel={handleCloseMostRecentRunPanel}
          isPanelExpanded={isMostRecentRunPanelExpanded}
          panelExpandControl={mostRecentPanelExpandControl}
        />
      )}
    </SynPanelStack>
  )
}
