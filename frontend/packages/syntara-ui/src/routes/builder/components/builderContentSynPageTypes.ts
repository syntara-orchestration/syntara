import type { Approval, ExecutionsAPI, FormDefinition, WorkflowAPI } from '@syntara/contracts'
import type { Node } from '@xyflow/react'
import type { ComponentProps, Dispatch } from 'react'

import type { PaginationFooterProps } from '../../../components/table/PaginationFooter'
import type { FilterConfig } from '../../../types/filters'
import type { RunDetailsPanelExpandControl } from '../../executions/RunDetailsPanelExpandButton'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { BuilderFlow } from '../BuilderFlow'
import type { BuilderAction, BuilderState, ValidationError } from '../builderReducer'
import type { BuilderWorkflowPageHeaderProps } from '../BuilderWorkflowPageHeader'
import type { useBuilderDialogProps } from '../hooks/useBuilderDialogProps'
import type { UseBuilderVersionPanelReturn } from '../hooks/useBuilderVersionPanel'
import type { useStepEditorAutoSubmitRef } from '../hooks/useStepEditorAutoSubmit'
import type { BuilderFlowProps } from '../types'
import type { BuilderPermissions } from '../useBuilderPermissions'

import type { BuilderDialogs } from './BuilderDialogs'
import type { StepEditorOverlay } from './StepEditorOverlay'

type WorkflowWithVersion = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']
type Execution = ExecutionsAPI.components['schemas']['ExecutionRead']

export type BuilderCanvasState = Pick<
  BuilderState,
  'validationErrors' | 'validationBannerDismissed' | 'validationSource' | 'newNodeDesiredPosition'
>

export type BuilderStepEditorState = Pick<
  BuilderState,
  'stepEditorMode' | 'stepEditorStepTypeId' | 'stepEditorStepSubtypeId'
>

export type BuilderContentSynPageProps = Readonly<{
  isWorkflowBuilderQolEnabled: boolean
  builderPageHeaderProps: BuilderWorkflowPageHeaderProps
  openPublishDialog: () => void
  builderPermissions: BuilderPermissions
  isBuiltin: boolean
  canvasState: BuilderCanvasState
  stepEditorState: BuilderStepEditorState
  dispatch: Dispatch<BuilderAction>
  handleNavigateToStep: (stepId: string) => void
  versionPanel: UseBuilderVersionPanelReturn
  workflowId: BuilderFlowProps['workflowId']
  isAddStepPanelOpen: boolean
  selectedNode: Node<NodeType['data']> | null
  sourceNodeId: string | null
  sourceHandle: string | null | undefined
  edgeIdToReplace: string | null
  canvasExecutionStatus: BuilderFlowProps['executionStatus']
  copiedRunActivityIds: BuilderFlowProps['copiedRunActivityIds']
  isStepEditorOpen: boolean
  confirmDialogOpen: boolean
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
  hasNoWorkflowSteps: boolean
  replacementNodeId: string | null
  historyCardOpen: boolean
  isNew: boolean
  executions: Execution[]
  handleExecutionNavigate: (id: string) => void
  executionFilters: FilterConfig[]
  handleExecutionFilterChange: (filters: FilterConfig[]) => void
  executionPaginationFooterProps: PaginationFooterProps
  detailsOpen: boolean
  workflowName: string
  workflowDescription: string
  markDirty: () => void
  approvalViewOpen: boolean
  pendingApproval: Approval | null
  approvalMessage: string | undefined
  handleApprovalClose: () => void
  handleApprovalDismiss: () => void
  setLocation: (path: string) => void
  autoSubmitRef: ReturnType<typeof useStepEditorAutoSubmitRef>
  handleConnectFromPanel: ComponentProps<typeof StepEditorOverlay>['onConnect']
  handleCloseStepEditor: () => void
  handleAddStepFromPanel: ComponentProps<typeof StepEditorOverlay>['onAddStep']
  builderProjectId: string | undefined
  workflowMetadata: ComponentProps<typeof StepEditorOverlay>['workflowMetadata']
  handleRunStep: (nodeId: string) => Promise<void>
  validationErrors?: ValidationError[]
  onFormDefinitionCommitted?: (nodeId: string, formDefinition: FormDefinition) => void
  dialogProps: ReturnType<typeof useBuilderDialogProps>
  conflictDialogProps: ComponentProps<typeof BuilderDialogs>['conflictDialogProps']
  unsavedStepEditorDialogOpen: boolean
  pendingDuplicateNavigation: string | null
  handleSaveBeforeDuplicateNavigation: () => Promise<boolean>
  handleNavigateWithoutSaving: () => void
  handleCancelDuplicateNavigation: () => void
}>
